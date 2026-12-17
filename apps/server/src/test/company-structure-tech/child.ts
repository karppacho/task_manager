import assert from 'node:assert/strict'
import { CreateTaskInput } from '@task-manager/shared/model'
import { createDb } from '../../db/client'
import { ok, once, type Kit } from '../../mcp/common'
import { drainFileCleanup } from '../../modules/attachments/cleanup'
import { loadActors } from '../../modules/rights/actor'
import { TaskService } from '../../modules/tasks/service'
import { LocalStorage } from '../../storage/local'
import { event, guardUrl, readManifest } from './support'

interface Start { mode: 'crash-create' | 'replay' | 'drain'; url: string; userId: string; key: string; title: string; runId: string }
const send = (message: object) => new Promise<void>((resolve, reject) => process.send!(message, (error: Error | null) => error ? reject(error) : resolve()))

assert.ok(process.send, 'This proof child requires its own parent IPC channel')
process.once('message', (message: Start) => { void run(message).catch(async (error: unknown) => {
  // Never dump a connection object or a full task result.
  await send({ type: 'failed', pid: process.pid, error: error instanceof Error ? error.message : 'Child proof failed' })
  process.exit(1)
}) })

async function run(input: Start): Promise<void> {
  const manifest = await readManifest()
  assert.match(input.runId, /^[a-f0-9]{24}$/)
  const raw = guardUrl(input.url, manifest, manifest.names.work)
  const handle = createDb(raw, { max: 2 })
  let closed = false
  try {
    const marker = (await handle.pool.query("SELECT shobj_description(oid,'pg_database') marker FROM pg_database WHERE datname=current_database()" )).rows[0].marker
    assert.equal(marker, manifest.markers[manifest.names.work])
    const actor = (await loadActors(handle.db, [input.userId])).get(input.userId)!
    assert.ok(actor)
    const kit = { ctx: { db: handle.db, actor } } as Kit
    await event(manifest, { state: 'child-started', mode: input.mode, pid: process.pid, runId: input.runId })
    if (input.mode === 'drain') {
      const claimed = await drainFileCleanup(handle.db, new LocalStorage(manifest.storage))
      const pending = Number((await handle.pool.query('SELECT count(*) n FROM file_cleanup_outbox')).rows[0].n)
      await send({ type: 'drained', pid: process.pid, runId: input.runId, claimed, pending })
    } else {
      let callback = false
      const result = await once(kit, 'create_task', input.key, async () => {
        callback = true
        assert.equal(input.mode, 'crash-create', 'Replay must not invoke the operational callback')
        const task = await new TaskService(handle.db).create(actor, CreateTaskInput.parse({
          title: input.title, responsibleId: actor.id, dueDate: '2099-12-20',
        }))
        // ALS execution marker and refs are committed, but once's separate result finalizer has not run.
        const exitGate = new Promise<never>((_resolve, reject) => {
          process.once('message', (command: { type: string; runId: string }) => {
            if (command.type !== 'exit-before-finalizer' || command.runId !== input.runId) { reject(Error('Invalid controlled-exit command')); return }
            void handle.close().then(async () => {
              closed = true
              await event(manifest, { state: 'child-controlled-exit', pid: process.pid, runId: input.runId, beforeFinalizer: true })
              process.exit(0)
            }, reject)
          })
        })
        await send({ type: 'committed', pid: process.pid, runId: input.runId, taskId: task.id })
        await exitGate
        return ok('Unreachable full task response', { task })
      })
      assert.equal(input.mode, 'replay')
      await send({ type: 'replayed', pid: process.pid, runId: input.runId, callback, result })
    }
  } finally {
    if (!closed) await handle.close()
  }
  await event(manifest, { state: 'child-finished', mode: input.mode, pid: process.pid, runId: input.runId })
  process.disconnect!()
}
