/** Standalone, small local QA proof. Not a load test, application server, or production backup tool. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createDb, runMigrations, type DbHandle } from '../../db/client'
import { seedReferenceData } from '../../db/reference-data'
import { users } from '../../db/schema'
import { AttachmentService } from '../../modules/attachments/service'
import { previewKeyOf } from '../../modules/attachments/preview'
import { ChatService } from '../../modules/chats/service'
import { loadActors } from '../../modules/rights/actor'
import { TaskRemovalService } from '../../modules/tasks/removal'
import { TaskService } from '../../modules/tasks/service'
import { LocalStorage } from '../../storage/local'
import { Databases, event, filePath, fingerprint, identifier, readManifest, save, sha256, type Manifest } from './support'

type Mode = 'crash-create' | 'replay' | 'drain'
type Message = { type: string; pid: number; runId: string; taskId?: string; callback?: boolean; result?: { structuredContent?: unknown }; claimed?: number; pending?: number; error?: string }

async function child(manifest: Manifest, mode: Mode, input: { url: string; userId: string; key: string; title: string }) {
  const runId = randomBytes(12).toString('hex')
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', COMPANY_AUDIT_DIR: manifest.audit }
  // No ambient DATABASE_URL, .env loader, Telegram/push/S3 credentials, NODE_OPTIONS or production tokens.
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]
  const entry = fileURLToPath(new URL('./child.ts', import.meta.url))
  const proc = spawn(process.execPath, ['--import', 'tsx', entry], { cwd: manifest.candidate, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
  let message: Message | undefined
  let output = ''
  proc.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString() })
  proc.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString() })
  await event(manifest, { state: 'child-spawned', mode, pid: proc.pid, runId })
  try {
    return await new Promise<{ message: Message; pid: number; exitCode: number | null }>((resolve, reject) => {
      const timer = setTimeout(() => { proc.kill(); reject(Error(`Owned ${mode} child timed out`)) }, 60_000)
      proc.once('error', (error) => { clearTimeout(timer); reject(error) })
      proc.on('message', (value: Message) => {
        try {
          if (value.type === 'failed') throw Error(`Owned child failed: ${value.error}`)
          assert.equal(value.pid, proc.pid); assert.equal(value.runId, runId)
          message = value
          if (mode === 'crash-create') {
            assert.equal(value.type, 'committed')
            proc.send({ type: 'exit-before-finalizer', runId })
          }
        } catch (error) { clearTimeout(timer); proc.kill(); reject(error) }
      })
      proc.once('exit', (exitCode) => {
        clearTimeout(timer)
        if (exitCode !== 0 || !message || output.trim()) reject(Error(`Owned ${mode} child exited unexpectedly (${exitCode}); output length=${output.length}`))
        else resolve({ message, pid: proc.pid!, exitCode })
      })
      proc.send({ mode, ...input, runId })
    })
  } finally {
    // Never return while a timed-out own process still holds a pool.
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => { proc.once('exit', () => resolve()); proc.kill() })
    }
  }
}

async function checkFiles(manifest: Manifest, root: string, keys: string[]) {
  return Promise.all(keys.map(async (key) => ({ key, bytes: (await readFile(await filePath(manifest, root, key))).length,
    sha256: sha256(await readFile(await filePath(manifest, root, key))) })))
}

const manifest = await readManifest()
assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: manifest.candidate, encoding: 'utf8' }).trim(), 'test/company-structure')
assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: manifest.candidate, encoding: 'utf8' }).trim(), manifest.head)
const raw = (await readFile(join(manifest.audit, 'private', 'test-database-url.txt'), 'utf8')).trim()
const dbs = new Databases(manifest, raw)
const storage = new LocalStorage(manifest.storage)
let handle: DbHandle | undefined
const processes: object[] = []
const keys: string[] = []
const report: Record<string, unknown> = { success: false, kind: 'synthetic-local-template-and-files-rehearsal', resourceId: manifest.resourceId,
  parentPid: process.pid, databases: manifest.names, processes }
const close = async () => { const current = handle; handle = undefined; await current?.close() }
await dbs.client.connect()
try {
  assert.ok(await dbs.owns(manifest.names.admin))
  await dbs.create(manifest.names.work)
  handle = createDb(dbs.url(manifest.names.work), { max: 2 })
  await runMigrations(handle.db)
  await seedReferenceData(handle.db)
  const [owner] = await handle.db.insert(users).values({ login: 'qa6-owner', firstName: 'QA6', lastName: 'Synthetic', role: 'owner', isAdmin: true }).returning()
  assert.ok(owner)
  const userId = owner.id, key = 'stage6-controlled-crash-create', title = 'QA6 private title must never survive replay'
  await close()
  const first = await child(manifest, 'crash-create', { url: dbs.url(manifest.names.work), userId, key, title })
  processes.push({ mode: 'crash-create', pid: first.pid, exitCode: first.exitCode })
  const taskId = first.message.taskId!
  assert.match(taskId, /^[a-f0-9-]{36}$/)
  handle = createDb(dbs.url(manifest.names.work), { max: 2 })
  const { rows: [receiptBefore] } = await handle.pool.query('SELECT result,executed_at,task_ids FROM mcp_requests WHERE user_id=$1 AND key=$2', [userId, key])
  assert.equal(receiptBefore.result, null); assert.ok(receiptBefore.executed_at)
  assert.deepEqual(receiptBefore.task_ids, [taskId])
  assert.equal(Number((await handle.pool.query('SELECT count(*) n FROM tasks WHERE id=$1', [taskId])).rows[0].n), 1)
  report.crashWindow = { childExitedBeforeFinalizer: true, resultNull: true, executedAtPresent: true, refsRetained: true }

  const actor = (await loadActors(handle.db, [userId])).get(userId)!
  const files = new AttachmentService(handle.db, storage), chats = new ChatService(handle.db)
  await mkdir(manifest.storage, { recursive: true }); await mkdir(manifest.backupFiles, { recursive: true })
  const sharp = (await import('sharp')).default
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ffcc00' } }).png().toBuffer()
  const webp = await sharp(png).webp().toBuffer()
  const originals = ['original', 'sent', 'unsent'].map((name) => `tasks/${taskId}/${name}`)
  for (const original of originals) for (const objectKey of [original, previewKeyOf(original)]) {
    await filePath(manifest, manifest.storage, objectKey)
    const bytes = objectKey === original ? png : webp
    await storage.put(objectKey, Readable.from(bytes), { contentType: objectKey === original ? 'image/png' : 'image/webp', size: bytes.length })
    keys.push(objectKey)
  }
  const meta = (storageKey: string) => ({ storageKey, fileName: 'synthetic.png', mime: 'image/png', sizeBytes: png.length })
  const attachment = await files.create(actor, taskId, meta(originals[0]!))
  const sent = await files.createChatFile(actor, taskId, meta(originals[1]!))
  await chats.postToTask(actor, taskId, { body: 'QA6 synthetic message', attachmentIds: [sent.id] })
  await files.createChatFile(actor, taskId, meta(originals[2]!))
  await chats.markRead(actor, taskId)
  const attachmentKinds = async () => (await handle!.pool.query(`SELECT
    count(*) FILTER (WHERE task_id IS NOT NULL)::int task_files,
    count(*) FILTER (WHERE message_id IS NOT NULL)::int sent_message_files,
    count(*) FILTER (WHERE chat_key IS NOT NULL AND message_id IS NULL)::int unsent_chat_files FROM attachments`)).rows[0]
  assert.deepEqual(await attachmentKinds(), { task_files: 1, sent_message_files: 1, unsent_chat_files: 1 })
  await new TaskService(handle.db).details(actor, taskId)
  await close()

  const before = await fingerprint(dbs.url(manifest.names.work), manifest)
  const beforeFiles = await checkFiles(manifest, manifest.storage, keys)
  for (const objectKey of keys) {
    const target = await filePath(manifest, manifest.backupFiles, objectKey)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(await filePath(manifest, manifest.storage, objectKey), target)
  }
  assert.deepEqual(await checkFiles(manifest, manifest.backupFiles, keys), beforeFiles)
  await dbs.create(manifest.names.backup, manifest.names.work)
  await dbs.seal(manifest.names.backup)
  await save(manifest, 'before-fingerprint.json', before)
  await save(manifest, 'files-manifest.json', beforeFiles)

  handle = createDb(dbs.url(manifest.names.work), { max: 2 })
  const removal = new TaskRemovalService(handle.db)
  const preview = await removal.preview(actor, taskId)
  await removal.remove(actor, taskId, preview.previewToken)
  const count = async (table: 'tasks' | 'attachments' | 'messages' | 'chat_reads' | 'file_cleanup_outbox') =>
    Number((await handle!.pool.query(`SELECT count(*) n FROM ${identifier(table)}`)).rows[0].n)
  assert.equal(await count('tasks'), 0); assert.equal(await count('attachments'), 0)
  assert.equal(await count('messages'), 0); assert.equal(await count('chat_reads'), 0)
  const deletedMetadata = await attachmentKinds()
  assert.deepEqual(deletedMetadata, { task_files: 0, sent_message_files: 0, unsent_chat_files: 0 })
  report.deletedMetadata = deletedMetadata
  assert.equal(await count('file_cleanup_outbox'), 3)
  await assert.rejects(() => new AttachmentService(handle!.db, storage).findVisible(actor, attachment.id), { status: 404 })
  await close()
  const drain = await child(manifest, 'drain', { url: dbs.url(manifest.names.work), userId, key, title })
  processes.push({ mode: 'drain', pid: drain.pid, exitCode: drain.exitCode })
  assert.equal(drain.message.claimed, 3); assert.equal(drain.message.pending, 0)
  for (const objectKey of keys) {
    const path = await filePath(manifest, manifest.storage, objectKey)
    await assert.rejects(() => readFile(path), { code: 'ENOENT' })
  }
  report.persistentCleanup = { newProcess: true, queuedBeforeWorker: 3, claimed: drain.message.claimed, remaining: drain.message.pending, originalsAndPreviewsAbsent: keys.length }

  const replay = await child(manifest, 'replay', { url: dbs.url(manifest.names.work), userId, key, title })
  processes.push({ mode: 'replay', pid: replay.pid, exitCode: replay.exitCode })
  assert.notEqual(first.pid, replay.pid)
  assert.equal(replay.message.callback, false)
  assert.deepEqual(replay.message.result?.structuredContent, { repeated: true, removed: true })
  assert.ok(!JSON.stringify(replay.message.result).includes(title)); assert.ok(!JSON.stringify(replay.message.result).includes(taskId))
  handle = createDb(dbs.url(manifest.names.work), { max: 2 })
  const { rows: [retained] } = await handle.pool.query('SELECT executed_at,task_ids,redacted_at,result FROM mcp_requests WHERE user_id=$1 AND key=$2', [userId, key])
  assert.ok(retained.executed_at); assert.ok(retained.redacted_at); assert.deepEqual(retained.task_ids, [taskId])
  assert.ok(!JSON.stringify(retained.result).includes(title)); assert.equal(await count('tasks'), 0)
  report.processRestart = { literalNewOsProcess: true, callbackCalled: false, recreatedTasks: 0, contentFree: true, removed: true, repeated: true, executionKeyAndRefsRetained: true }
  await close()
  const removed = await fingerprint(dbs.url(manifest.names.work), manifest)
  assert.notEqual(removed.sha256, before.sha256)
  await save(manifest, 'removed-fingerprint.json', removed)

  await dbs.drop(manifest.names.work)
  await dbs.create(manifest.names.work, manifest.names.backup)
  await dbs.client.query(`ALTER DATABASE ${dbs.allowed(manifest.names.work)} ALLOW_CONNECTIONS true`)
  for (const objectKey of keys) {
    const target = await filePath(manifest, manifest.storage, objectKey)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(await filePath(manifest, manifest.backupFiles, objectKey), target)
  }
  const restored = await fingerprint(dbs.url(manifest.names.work), manifest)
  assert.deepEqual(restored, before)
  assert.deepEqual(await checkFiles(manifest, manifest.storage, keys), beforeFiles)
  handle = createDb(dbs.url(manifest.names.work), { max: 2 })
  const freshActor = (await loadActors(handle.db, [userId])).get(userId)!
  const details = await new TaskService(handle.db).details(freshActor, taskId)
  assert.equal(details.task.id, taskId)
  assert.equal((await new AttachmentService(handle.db, storage).findVisible(freshActor, attachment.id)).id, attachment.id)
  for (const objectKey of keys) {
    const found = await storage.get(objectKey), chunks: Buffer[] = []
    for await (const chunk of found.stream) chunks.push(Buffer.from(chunk))
    assert.equal(sha256(Buffer.concat(chunks)), beforeFiles.find((file) => file.key === objectKey)!.sha256)
  }
  await close()
  await save(manifest, 'restored-fingerprint.json', restored)
  report.restore = { allTables: before.tables.length, sequences: before.sequences.length, schemaCatalogKinds: Object.keys(before.catalog), exactFingerprintEqual: true,
    sha256: before.sha256, files: beforeFiles.length, exactFileHashesEqual: true, taskAndAttachmentAccessible: true }
  report.success = true
} catch (error) {
  report.failure = error instanceof Error ? error.message : 'Standalone QA failed'
  process.exitCode = 1
} finally {
  try { await close() } finally {
    const cleanup: object[] = []
    for (const name of [manifest.names.work, manifest.names.backup]) {
      try { await dbs.drop(name); cleanup.push({ database: name, absent: !await dbs.owns(name) }) }
      catch (error) { cleanup.push({ database: name, error: error instanceof Error ? error.message : 'Cleanup failed' }); process.exitCode = 1 }
    }
    for (const root of [manifest.storage, manifest.backupFiles]) for (const objectKey of keys) {
      try {
        const path = await filePath(manifest, root, objectKey)
        await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
        await assert.rejects(() => readFile(path), { code: 'ENOENT' })
      }
      catch { cleanup.push({ fileCleanupFailed: true, key: objectKey }); process.exitCode = 1 }
    }
    report.cleanup = cleanup
    report.cleanupFiles = { exactOwnPaths: keys.length * 2, allAbsent: !cleanup.some((item) => 'fileCleanupFailed' in item) }
    await dbs.client.end()
    await save(manifest, 'proof-report.json', report)
  }
}
console.log(JSON.stringify({ success: report.success, cleanupSucceeded: !process.exitCode, report: 'proof-report.json' }))
