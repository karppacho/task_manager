/** Private child-process support for check-pwa-session.mjs. Never mounted by the application. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cp } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { LoginInput } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../app'
import { encryptSecret, generateRecoveryCodes, generateTotpSecret, hashPassword, parseEncryptionKey } from '../auth'
import { loadConfig } from '../config'
import { attachments, recoveryCodes, sessions, taskEvents, users } from '../db/schema'
import { liveHub } from '../modules/chats/hub'
import { createCompany, type Person } from './company'
import { createTestDb } from './test-db'

const port = Number(process.env.PWA_SERVER_PORT)
const dist = process.env.PWA_WEB_DIST
const storage = process.env.PWA_FILE_STORAGE
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
assert.equal(database.hostname, '127.0.0.1')
assert.equal(database.port, '5433')
assert.ok(port >= 3500 && port < 3600, 'Use an explicitly probed verification port')
assert.ok(dist && storage && process.send, 'Run only through the private browser harness')
const testDb = await createTestDb()
const origin = `http://127.0.0.1:${port}`
let app: ReturnType<typeof buildApp> | undefined
const requests: Record<string, number> = {}
const responses: Record<string, number> = {}
let offline = false
let holdLogout = false
const releaseLogout = new Set<() => void>()
let loseNextUpload = false
let holdRetry = false
const releaseRetry = new Set<() => void>()
type GateConfig = { gateId: string; path: string; method: string; stage: 'headers' | 'body' }
type Gate = GateConfig & { entered?: boolean; released?: boolean; enteredAt?: number; releasedAt?: number; requestId?: string; status?: number; resume: () => void; wait: Promise<void> }
const gates = new Map<string, Gate>()
const safePath = (path: string) => path.replace(/(\/api\/auth\/password\/|\/api\/invites\/)[^/?]+/g, '$1[redacted]')
const enterGate = (gate: Gate, requestId: string, status?: number) => { gate.entered = true; gate.enteredAt = Date.now(); gate.requestId = requestId; gate.status = status }
const uploadRequests: { requestId: string; uploadId: string | undefined }[] = []
let lostUpload: { requestId: string; uploadId: string; originalCommitted201: boolean; injected502: boolean } | undefined
let closing: Promise<void> | undefined

async function close() {
  if (closing) return closing
  closing = (async () => {
    for (const done of releaseLogout) done()
    releaseLogout.clear()
    for (const done of releaseRetry) done()
    releaseRetry.clear()
    for (const gate of gates.values()) gate.resume()
    try {
      try {
        const active = await testDb.db.select({ id: sessions.id }).from(sessions)
        liveHub.closeSessions(active.map(({ id }) => id))
      } finally { await app?.close() }
    } finally { await testDb.drop() }
  })()
  return closing
}

try {
  const encryptionKey = randomBytes(32).toString('base64')
  const config = loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: origin,
    WEB_DIST: resolve(dist), FILE_STORAGE_DIR: resolve(storage), TOTP_ENCRYPTION_KEY: encryptionKey })
  app = buildApp(config, { db: testDb.db, schedule: false })
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0]!
    requests[safePath(path)] = (requests[safePath(path)] ?? 0) + 1
    if (offline && path.startsWith('/api/')) {
      // A real network failure, not an HTTP502 that must stay distinguishable from an offline snapshot.
      request.raw.socket.destroy()
      return
    }
    if (holdLogout && /^\/api\/auth\/logout(-all)?$/.test(path)) {
      await new Promise<void>((done) => releaseLogout.add(done))
    }
    if (request.method === 'POST' && /^\/api\/tasks\/[^/]+\/attachments$/.test(path)) {
      const uploadId = typeof request.headers['x-upload-id'] === 'string' ? request.headers['x-upload-id'] : undefined
      uploadRequests.push({ requestId: request.id, uploadId })
      if (holdRetry && uploadId === lostUpload?.uploadId) await new Promise<void>((done) => releaseRetry.add(done))
    }
  })
  app.addHook('onSend', async (request, reply, payload) => {
    const gate = [...gates.values()].find((entry) => !entry.entered && entry.path === request.url.split('?')[0] && entry.method === request.method)
    if (gate) {
      enterGate(gate, request.id, reply.statusCode)
      if (gate.stage === 'headers') await gate.wait
      else {
        assert.ok(typeof payload === 'string' || Buffer.isBuffer(payload), 'Body gates accept real serialized JSON only')
        const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
        reply.removeHeader('content-length')
        return Readable.from((async function* () { yield bytes.subarray(0, 1); await gate.wait; yield bytes.subarray(1) })())
      }
    }
    if (loseNextUpload && request.method === 'POST' && /^\/api\/tasks\/[^/]+\/attachments$/.test(request.url) && reply.statusCode === 201) {
      const uploadId = request.headers['x-upload-id']
      assert.equal(typeof uploadId, 'string')
      const [committed] = await testDb.db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, uploadId as string))
      assert.ok(committed, 'The real attachment transaction committed before the gateway loses its201')
      loseNextUpload = false
      lostUpload = { requestId: request.id, uploadId: committed.id, originalCommitted201: true, injected502: true }
      reply.code(502).type('application/json')
      return JSON.stringify({ error: 'internal', message: 'Проверочный шлюз потерял успешный ответ' })
    }
    return payload
  })
  app.addHook('onResponse', async (request, reply) => {
    const key = `${safePath(request.url.split('?')[0]!)}:${reply.statusCode}`
    responses[key] = (responses[key] ?? 0) + 1
  })
  await app.ready()
  const company = await createCompany(testDb, app)
  const password = 'Browser smoke 5th November!'
  const passwordHash = await hashPassword(password)
  const taskIds: Record<string, string> = {}
  const credentials: Record<string, { login: string; password: string; recoveryCodes: string[]; id: string }> = {}
  for (const who of ['e1', 'e2'] as const) {
    // company.ts logins are deliberately short DB fixtures; real UI/API login requires at least3 characters.
    const input = LoginInput.parse({ login: `pwa.${who}`, password })
    const secret = generateTotpSecret()
    const codes = generateRecoveryCodes()
    await testDb.db.update(users).set({ login: input.login, passwordHash, totpEnabled: true,
      totpSecretEnc: encryptSecret(secret, parseEncryptionKey(encryptionKey)) }).where(eq(users.id, company.ids[who]))
    await testDb.db.insert(recoveryCodes).values(codes.hashes.map((codeHash) => ({ userId: company.ids[who], codeHash })))
    credentials[who] = { login: input.login, password, recoveryCodes: codes.codes, id: company.ids[who] }
    const created = await company.call('o', 'POST', '/api/tasks', {
      title: `PWA_PRIVATE_${who.toUpperCase()}`, responsibleId: company.ids[who], dueDate: '2026-12-20',
    })
    assert.equal(created.statusCode, 201, `Fixture task ${who}: ${created.body}`)
    taskIds[who] = created.json<{ id: string }>().id
  }
  process.on('message', (message: { id: number; method: string; who?: Person; value?: boolean; gate?: GateConfig; gateId?: string; artifact?: 'baseline' | 'candidate' }) => {
    void (async () => {
      let result: unknown
      if (message.method === 'offline') { offline = message.value === true; result = offline }
      else if (message.method === 'gate') {
        assert.ok(message.gate && !gates.has(message.gate.gateId))
        let resume!: () => void
        const wait = new Promise<void>((done) => { resume = done })
        const gate: Gate = { ...message.gate, wait, resume: () => { if (!gate.released) gate.releasedAt = Date.now(); gate.released = true; resume() } }
        gates.set(gate.gateId, gate)
        result = true
      } else if (message.method === 'gateState' || message.method === 'releaseGate') {
        const gate = gates.get(message.gateId!)
        assert.ok(gate)
        if (message.method === 'releaseGate') gate.resume()
        result = { gateId: gate.gateId, path: safePath(gate.path), stage: gate.stage, entered: !!gate.entered,
          released: !!gate.released, enteredAt: gate.enteredAt, releasedAt: gate.releasedAt, requestId: gate.requestId, status: gate.status }
      } else if (message.method === 'artifact') {
        const source = message.artifact === 'baseline' ? process.env.PWA_BASELINE_ARTIFACT : process.env.PWA_CANDIDATE_ARTIFACT
        assert.ok(source && dirname(resolve(source)) === dirname(resolve(dist)) && resolve(source) !== resolve(dist))
        await cp(source, dist, { recursive: true }) // Only two owned build artifacts; retain old hashed assets during SW handover.
        result = message.artifact
      } else if (message.method === 'passwordLink') {
        assert.ok(message.who === 'e1' || message.who === 'e2')
        const response = await company.call('o', 'POST', `/api/users/${company.ids[message.who]}/password-link`)
        assert.equal(response.statusCode, 200, response.body)
        result = response.json()
      }
      else if (message.method === 'holdLogout') {
        holdLogout = message.value === true
        if (!holdLogout) { for (const done of releaseLogout) done(); releaseLogout.clear() }
        result = holdLogout
      } else if (message.method === 'loseUpload') { loseNextUpload = true; result = true }
      else if (message.method === 'holdRetry') {
        holdRetry = message.value === true
        if (!holdRetry) { for (const done of releaseRetry) done(); releaseRetry.clear() }
        result = holdRetry
      } else if (message.method === 'uploadSnapshot') {
        const rows = await testDb.db.select({ id: attachments.id, name: attachments.fileName }).from(attachments).where(eq(attachments.taskId, taskIds.e2!))
        const events = await testDb.db.select({ id: taskEvents.id }).from(taskEvents)
          .where(and(eq(taskEvents.taskId, taskIds.e2!), eq(taskEvents.type, 'attachment_added')))
        result = { lostUpload, requests: [...uploadRequests], rows, attachmentAddedEvents: events.length }
      } else if (message.method === 'revokeHttp') {
        assert.ok(message.who === 'e1' || message.who === 'e2')
        // Keep the socket open deliberately: this scenario must observe a protected HTTP401 first.
        await testDb.db.delete(sessions).where(eq(sessions.userId, company.ids[message.who]))
        result = true
      } else if (message.method === 'disable') {
        assert.ok(message.who === 'e1' || message.who === 'e2')
        const response = await company.call('o', 'POST', `/api/users/${company.ids[message.who]}/disable`)
        assert.equal(response.statusCode, 200, response.body)
        result = true
      } else if (message.method === 'snapshot') {
        result = { requests: { ...requests }, responses: { ...responses }, sockets: liveHub.size }
      } else if (message.method === 'close') {
        await close()
        process.send?.({ id: message.id, result: true })
        process.disconnect?.()
        return
      } else throw new Error(`Unknown private harness operation ${message.method}`)
      process.send?.({ id: message.id, result })
    })().catch((error: unknown) => process.send?.({ id: message.id, error: error instanceof Error ? error.message : 'Harness control failed' }))
  })
  process.once('disconnect', () => { void close().then(() => process.exit(0), () => process.exit(1)) })
  process.once('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)) })
  await app.listen({ host: '127.0.0.1', port })
  process.send({ type: 'ready', origin, pid: process.pid,
    database: new URL(testDb.pool.options.connectionString!).pathname.slice(1), credentials, taskIds })
} catch (error) {
  await close()
  throw error
}
