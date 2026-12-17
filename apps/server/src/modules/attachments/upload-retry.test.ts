import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Actor, AttachmentDto, Task } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { attachments, sessions, taskEvents, tasks, users } from '../../db/schema'
import { LocalStorage } from '../../storage/local'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { AttachmentService } from './service'

type Who = 'owner' | 'alpha' | 'beta' | 'gamma'
const PDF = Buffer.from('%PDF-1.7\nAAA\n%%EOF\n')
const OTHER_PDF = Buffer.from('%PDF-1.7\nBBB\n%%EOF\n')

function multipart(content = PDF, name = 'contract.pdf', mime = 'application/pdf') {
  const boundary = `tm-retry-${randomUUID()}`
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
      content, Buffer.from(`\r\n--${boundary}--\r\n`)]) }
}

function post(url: string, cookie: string, uploadId: string, content = PDF): Promise<{ status: number; body: string }> {
  const body = multipart(content)
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', agent: false,
      headers: { ...body.headers, cookie, 'x-upload-id': uploadId, 'content-length': body.payload.length } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString() }))
    })
    request.on('error', reject)
    request.end(body.payload)
  })
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

async function waitForGate(promise: Promise<void>) {
  let timer!: ReturnType<typeof setTimeout>
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Upload did not reach the storage barrier')), 8_000)
    })])
  } finally { clearTimeout(timer) }
}

describe.skipIf(!TEST_DATABASE_URL)('task upload idempotency', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let origin: string
  let storageDir: string
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>
  const config = () => loadConfig({ NODE_ENV: 'test', FILE_STORAGE_DIR: storageDir })

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'tm-upload-retry-'))
    testDb = await createTestDb()
    app = buildApp(config(), { db: testDb.db })
    for (const who of ['owner', 'alpha', 'beta', 'gamma'] as const) {
      const [user] = await testDb.db.insert(users).values({ login: who, firstName: who, lastName: 'Тестов',
        role: who === 'owner' ? 'owner' : 'member', isAdmin: who === 'owner', passwordHash: 'x' }).returning()
      ids[who] = user!.id
      tokens[who] = randomBytes(32).toString('base64url')
      await testDb.db.insert(sessions).values({ userId: user!.id, tokenHash: hashToken(tokens[who]), expiresAt: new Date(Date.now() + 86_400_000) })
    }
    origin = await app.listen({ host: '127.0.0.1', port: 0 })
  }, 60_000)
  afterEach(() => vi.restoreAllMocks())
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
    if (storageDir) {
      assert.equal(dirname(storageDir), tmpdir())
      assert.ok(storageDir.startsWith(join(tmpdir(), 'tm-upload-retry-')))
      await rm(storageDir, { recursive: true, force: true })
    }
  }, 60_000)

  async function task(responsible: Who = 'beta'): Promise<Task> {
    const result = await app.inject({ method: 'POST', url: '/api/tasks', cookies: { tm_session: tokens.alpha },
      payload: { title: 'Повтор загрузки', responsibleId: ids[responsible], dueDate: '2026-11-20' } })
    expect(result.statusCode, result.body).toBe(201)
    return result.json<Task>()
  }
  const upload = (who: Who, taskId: string, uploadId?: string, content = PDF, name?: string) => {
    const body = multipart(content, name)
    return app.inject({ method: 'POST', url: `/api/tasks/${taskId}/attachments`, cookies: { tm_session: tokens[who] },
      ...body, headers: { ...body.headers, ...(uploadId === undefined ? {} : { 'x-upload-id': uploadId }) } })
  }
  const rows = (taskId: string) => testDb.db.select().from(attachments).where(eq(attachments.taskId, taskId))
  const events = (taskId: string) => testDb.db.select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'attachment_added')))
  const objects = (taskId: string) => readdir(join(storageDir, 'tasks', taskId)).catch(() => [] as string[])
  async function onlyFile(taskId: string, id: string, content = PDF) {
    expect((await rows(taskId)).map((row) => row.id)).toEqual([id])
    expect(await events(taskId)).toHaveLength(1)
    expect(await objects(taskId)).toHaveLength(1)
    const result = await app.inject({ method: 'GET', url: `/api/attachments/${id}`, cookies: { tm_session: tokens.owner } })
    expect(result.statusCode).toBe(200)
    expect(result.rawPayload).toEqual(content)
  }

  it('survives a real lost 201 response, retry, list reload and a new app instance', async () => {
    const t = await task()
    const uploadId = randomUUID()
    const upstreamStatuses: number[] = []
    let discard = true
    const proxy = createServer((request, response) => {
      const upstream = httpRequest(`${origin}${request.url}`, { method: request.method, headers: request.headers, agent: false }, (answer) => {
        const chunks: Buffer[] = []
        answer.on('data', (chunk: Buffer) => chunks.push(chunk))
        answer.on('end', () => {
          upstreamStatuses.push(answer.statusCode!)
          if (discard) {
            discard = false
            // Nothing has been forwarded: the server committed, but the browser gets a network error instead of its 201.
            response.destroy()
          } else {
            response.writeHead(answer.statusCode!, answer.headers)
            response.end(Buffer.concat(chunks))
          }
        })
      })
      upstream.on('error', () => response.destroy())
      request.pipe(upstream)
    })
    const proxyOrigin = await listen(proxy)
    try {
      const url = `${proxyOrigin}/api/tasks/${t.id}/attachments`
      await expect(post(url, `tm_session=${tokens.beta}`, uploadId)).rejects.toMatchObject({ code: 'ECONNRESET' })
      expect(upstreamStatuses).toEqual([201])
      await onlyFile(t.id, uploadId)
      const response = await post(url, `tm_session=${tokens.beta}`, uploadId)
      expect(response.status).toBe(201)
      expect(JSON.parse(response.body).id).toBe(uploadId)
      await onlyFile(t.id, uploadId)
      const cold = buildApp(config(), { db: testDb.db })
      try {
        const list = await cold.inject({ method: 'GET', url: `/api/tasks/${t.id}/attachments`, cookies: { tm_session: tokens.beta } })
        expect(list.statusCode).toBe(200)
        expect(list.json<AttachmentDto[]>().map((file) => file.id)).toEqual([uploadId])
        const body = multipart()
        const replay = await cold.inject({ method: 'POST', url: `/api/tasks/${t.id}/attachments`, cookies: { tm_session: tokens.beta },
          ...body, headers: { ...body.headers, 'x-upload-id': uploadId } })
        expect(replay.statusCode, replay.body).toBe(201)
        expect(replay.json<AttachmentDto>().id).toBe(uploadId)
      } finally { await cold.close() }
      await onlyFile(t.id, uploadId)
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()))
    }
  })

  it.each([false, true])('serializes concurrent retries behind a real task lock (different bytes=%s)', async (different) => {
    const t = await task()
    const id = randomUUID()
    const client = await testDb.pool.connect()
    const bothStored = gate()
    const attempted: string[] = []
    const put = LocalStorage.prototype.put
    vi.spyOn(LocalStorage.prototype, 'put').mockImplementation(async function (this: LocalStorage, key, body, meta) {
      await put.call(this, key, body, meta)
      if (key.startsWith(`tasks/${t.id}/`)) {
        attempted.push(key)
        if (attempted.length === 2) bothStored.release()
      }
    })
    await client.query('BEGIN')
    await client.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [t.id])
    const requests = [post(`${origin}/api/tasks/${t.id}/attachments`, `tm_session=${tokens.beta}`, id),
      post(`${origin}/api/tasks/${t.id}/attachments`, `tm_session=${tokens.beta}`, id, different ? OTHER_PDF : PDF)]
    try {
      await waitForGate(bothStored.promise)
      expect(new Set(attempted).size).toBe(2)
      expect(await rows(t.id)).toHaveLength(0)
      await client.query('COMMIT')
      const results = await Promise.all(requests)
      expect(results.map((result) => result.status).sort()).toEqual(different ? [201, 409] : [201, 201])
      for (const result of results.filter((result) => result.status === 201)) expect(JSON.parse(result.body).id).toBe(id)
      await onlyFile(t.id, id, different && results[1]!.status === 201 ? OTHER_PDF : PDF)
      const [winner] = await rows(t.id)
      expect(attempted).toContain(winner!.storageKey)
      expect(await objects(t.id)).toEqual([winner!.storageKey.split('/').pop()])
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await Promise.allSettled(requests)
    }
  })

  it('does not deduplicate intentional identical files with different operation ids or old clients without a header', async () => {
    const t = await task()
    const first = randomUUID(), second = randomUUID()
    for (const id of [first, second, undefined, undefined]) {
      const result = await upload('beta', t.id, id)
      expect(result.statusCode, result.body).toBe(201)
      if (id) expect(result.json<AttachmentDto>().id).toBe(id)
    }
    expect(new Set((await rows(t.id)).map((row) => row.id)).size).toBe(4)
    expect(await events(t.id)).toHaveLength(4)
    expect(await objects(t.id)).toHaveLength(4)
  })

  it('rejects reused ids with changed bytes or metadata, preserving the winner', async () => {
    const t = await task(), id = randomUUID()
    expect((await upload('beta', t.id, id)).statusCode).toBe(201)
    expect((await upload('beta', t.id, id, OTHER_PDF)).statusCode).toBe(409)
    expect((await upload('beta', t.id, id, PDF, 'other-name.pdf')).statusCode).toBe(409)
    await onlyFile(t.id, id)
  })

  it('does not expose/reuse another uploader, task or chat attachment via an operation id', async () => {
    const t = await task(), other = await task(), id = randomUUID()
    expect((await upload('beta', t.id, id)).statusCode).toBe(201)
    for (const [who, taskId] of [['alpha', t.id], ['beta', other.id]] as const) {
      const result = await upload(who, taskId, id)
      expect(result.statusCode, result.body).toBe(404)
      expect(result.body).not.toContain('contract.pdf')
    }
    const chatBody = multipart()
    const chat = await app.inject({ method: 'POST', url: '/api/chats/general/files', cookies: { tm_session: tokens.beta }, ...chatBody })
    expect(chat.statusCode, chat.body).toBe(201)
    const chatId = chat.json<AttachmentDto>().id
    expect((await upload('beta', other.id, chatId)).statusCode).toBe(404)
    await onlyFile(t.id, id)
    expect(await rows(other.id)).toHaveLength(0)
    expect(await objects(other.id)).toHaveLength(0)
    const original = await app.inject({ method: 'GET', url: `/api/attachments/${chatId}`, cookies: { tm_session: tokens.beta } })
    expect(original.rawPayload).toEqual(PDF)
  })

  it('validates the optional UUID header before writing storage', async () => {
    const t = await task()
    for (const id of ['', 'not-a-uuid', `${randomUUID()}, ${randomUUID()}`]) expect((await upload('beta', t.id, id)).statusCode).toBe(400)
    expect(await rows(t.id)).toHaveLength(0)
    expect(await objects(t.id)).toHaveLength(0)
    const id = randomUUID()
    const upper = await upload('beta', t.id, id.toUpperCase())
    expect(upper.statusCode, upper.body).toBe(201)
    expect(upper.json<AttachmentDto>().id).toBe(id)
    expect((await upload('beta', t.id, id)).statusCode).toBe(201)
    await onlyFile(t.id, id)
  })

  it('rechecks lost visibility under the task lock after the upload has already written storage', async () => {
    const t = await task(), id = randomUUID()
    const stored = gate()
    const put = LocalStorage.prototype.put
    vi.spyOn(LocalStorage.prototype, 'put').mockImplementation(async function (this: LocalStorage, key, body, meta) {
      await put.call(this, key, body, meta)
      if (key.startsWith(`tasks/${t.id}/`)) stored.release()
    })
    const client = await testDb.pool.connect()
    await client.query('BEGIN')
    await client.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [t.id])
    const request = post(`${origin}/api/tasks/${t.id}/attachments`, `tm_session=${tokens.beta}`, id)
    try {
      await waitForGate(stored.promise)
      await client.query('UPDATE tasks SET responsible_id=$1 WHERE id=$2', [ids.owner, t.id])
      await client.query('COMMIT')
      const result = await request
      expect(result.status).toBe(404)
      expect(await rows(t.id)).toHaveLength(0)
      expect(await events(t.id)).toHaveLength(0)
      expect(await objects(t.id)).toHaveLength(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await Promise.allSettled([request])
    }
  })

  it('a replay after lost visibility or task completion returns no earlier success', async () => {
    const hidden = await task(), hiddenId = randomUUID()
    expect((await upload('beta', hidden.id, hiddenId)).statusCode).toBe(201)
    await testDb.db.update(tasks).set({ responsibleId: ids.owner }).where(eq(tasks.id, hidden.id))
    const denied = await upload('beta', hidden.id, hiddenId)
    expect(denied.statusCode).toBe(404)
    expect(denied.body).not.toContain(hiddenId)
    await onlyFile(hidden.id, hiddenId)
    const closed = await task(), closedId = randomUUID()
    expect((await upload('beta', closed.id, closedId)).statusCode).toBe(201)
    await testDb.db.update(tasks).set({ status: 'done', completedAt: new Date() }).where(eq(tasks.id, closed.id))
    const forbidden = await upload('beta', closed.id, closedId)
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.body).not.toContain(closedId)
    await onlyFile(closed.id, closedId)
  })

  it('a replay rechecks the session instead of returning a cached attachment', async () => {
    const t = await task('gamma'), id = randomUUID()
    expect((await upload('gamma', t.id, id)).statusCode).toBe(201)
    await testDb.db.delete(sessions).where(eq(sessions.tokenHash, hashToken(tokens.gamma)))
    const result = await upload('gamma', t.id, id)
    expect(result.statusCode).toBe(401)
    expect(result.body).not.toContain(id)
    await onlyFile(t.id, id)
  })

  it('rolls back both row and event and cleans the attempted object if event recording fails', async () => {
    const t = await task(), id = randomUUID()
    await testDb.pool.query(`CREATE FUNCTION fail_retry_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.task_id = '${t.id}'::uuid AND NEW.type = 'attachment_added' THEN RAISE EXCEPTION 'forced retry rollback'; END IF;
      RETURN NEW; END $$`)
    await testDb.pool.query('CREATE TRIGGER fail_retry_event BEFORE INSERT ON task_events FOR EACH ROW EXECUTE FUNCTION fail_retry_event()')
    try {
      expect((await upload('beta', t.id, id)).statusCode).toBe(500)
      expect(await rows(t.id)).toHaveLength(0)
      expect(await events(t.id)).toHaveLength(0)
      expect(await objects(t.id)).toHaveLength(0)
    } finally {
      await testDb.pool.query('DROP TRIGGER fail_retry_event ON task_events')
      await testDb.pool.query('DROP FUNCTION fail_retry_event()')
    }
    expect((await upload('beta', t.id, id)).statusCode).toBe(201)
    await onlyFile(t.id, id)
  })

  it.each([false, true])('keeps committed bytes after a lost COMMIT acknowledgement (lookup unavailable=%s)', async (lookupUnavailable) => {
    const t = await task(), id = randomUUID()
    const path = join(storageDir, `spool-${id}`)
    await writeFile(path, PDF)
    const logError = vi.fn()
    const service = new AttachmentService(testDb.db, new LocalStorage(storageDir), logError)
    const actor: Actor = { id: ids.beta, role: 'member', isAdmin: false, rights: [] }
    const transaction = testDb.db.transaction.bind(testDb.db)
    vi.spyOn(testDb.db, 'transaction').mockImplementationOnce(async (...args) => {
      await transaction(...args)
      throw new Error('COMMIT acknowledgement lost')
    })
    if (lookupUnavailable) vi.spyOn(testDb.db, 'select').mockImplementationOnce(() => { throw new Error('Database disconnected') })
    try {
      const spooled = { path, size: PDF.length, head: PDF.subarray(0, 16) }
      await expect(service.attachTaskFile(actor, t.id, spooled, { fileName: 'contract.pdf' }, id)).rejects.toThrow('COMMIT acknowledgement lost')
      expect(logError).toHaveBeenCalledTimes(lookupUnavailable ? 1 : 0)
      await onlyFile(t.id, id)
      const replay = await service.attachTaskFile(actor, t.id, spooled, { fileName: 'contract.pdf' }, id)
      expect(replay.id).toBe(id)
      await onlyFile(t.id, id)
    } finally { await rm(path, { force: true }) }
  })
})
