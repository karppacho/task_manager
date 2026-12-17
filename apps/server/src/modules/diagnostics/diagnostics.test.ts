import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { sessions, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('POST /api/diagnostics', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let token: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
  }, 60_000)

  beforeEach(async () => {
    const [user] = await testDb.db
      .insert(users)
      .values({ login: `diagnostics-${randomBytes(8).toString('hex')}`, firstName: 'Гамма', lastName: 'Глебов', passwordHash: 'x' })
      .returning()
    token = randomBytes(32).toString('base64url')
    await testDb.db.insert(sessions).values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const post = (payload: unknown, signedIn = true) =>
    app.inject({
      method: 'POST',
      url: '/api/diagnostics',
      cookies: signedIn ? { tm_session: token } : {},
      headers: { 'content-type': 'application/json' },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    })

  const note = { source: 'sw', event: 'push-click', details: { window: true, focus: 'refused', action: 'message', taskId: 'a5205905-68e3-4d21-9f92-9c43da317d6d' } }

  it('takes a note from a signed-in phone', async () => {
    expect((await post(note)).statusCode).toBe(204)
    expect((await post({ source: 'page', event: 'link' })).statusCode).toBe(204)
  })

  it('needs a session, before the body is even read', async () => {
    expect((await post(note, false)).statusCode).toBe(401)
    expect((await post({ ...note, details: { big: 'x'.repeat(4000) } }, false)).statusCode).toBe(401)
  })

  it('refuses a body over 2 KB', async () => {
    expect((await post({ ...note, details: { big: 'x'.repeat(4000) } })).statusCode).toBe(413)
  })

  it('refuses notes outside the closed vocabulary', async () => {
    expect((await post({ ...note, source: 'server' })).statusCode).toBe(400)
    expect((await post({ ...note, details: { text: 'x'.repeat(101) } })).statusCode).toBe(400)
    const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i]))
    expect((await post({ ...note, details: many })).statusCode).toBe(400)
  })

  it('accepts bounded connectivity batches and rejects raw addresses or additional fields', async () => {
    const connectivity = { source: 'page', event: 'connectivity', details: { runId: 'run_123456', events: [{ kind: 'http.error', at: Date.now(), route: 'workspace', reason: 'timeout', durationMs: 30_000 }] } }
    expect((await post(connectivity)).statusCode).toBe(204)
    expect((await post({ ...connectivity, details: { ...connectivity.details, url: 'https://secret.test' } })).statusCode).toBe(400)
  })

  it('rate limits the authenticated actor and never accepts a client id as authentication', async () => {
    for (let i = 0; i < 3; i++) expect((await post(note)).statusCode).toBe(204)
    const rejected = await post(note)
    expect(rejected.statusCode).toBe(429)
    expect(rejected.headers['retry-after']).toBe('30')
    expect((await app.inject({ method: 'POST', url: '/api/diagnostics', headers: { 'x-tm-page-run': 'run_123456', 'x-tm-diagnostics-only': '1' }, payload: note })).statusCode).toBe(401)
  })
})
