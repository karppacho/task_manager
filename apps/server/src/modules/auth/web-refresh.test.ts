import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import { buildApp } from '../../app'
import { decryptSecret, encryptSecret, generateToken, generateTotpSecret, hashToken, totpCode } from '../../auth'
import { WEB_ACCESS_TTL_MS, WEB_REFRESH_GRACE_MS, webTokenKey } from '../../auth/web-tokens'
import { loadConfig } from '../../config'
import { sessions, users, webSessionTokens } from '../../db/schema'
import { REFRESH_COOKIE, SESSION_COOKIE, type RequestActor } from '../../http/session'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createCompany } from '../../test/company'
import { observed, waitForLockWaiters } from '../../test/races'
import { currentActor } from '../admin/guards'
import { liveHub, SESSION_ENDED_CODE } from '../chats/hub'
import { RecoveryEmailService } from '../email/service'
import { createSession, createUserWithInvite } from './service'
import { createChallenge } from './challenge'
import { createPasswordLink } from './password-link'
import { closeWebSessions } from './web-sessions'
import { hasCurrentWebAccess, refreshWebSession, type WebSessionCredentials } from './web-refresh'

const encryptionKey = randomBytes(32)
const key = webTokenKey(encryptionKey)
const metadata = { userAgent: 'refresh-test', ip: '127.0.0.1' }
const epoch = 'unchanged-client-session-epoch'

describe.skipIf(!TEST_DATABASE_URL)('web refresh credentials on private Postgres5433', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let wsApp: FastifyInstance
  let sequence = 0
  const sockets = new Set<WebSocket>()
  const logs: string[] = []
  const db = () => testDb.db

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: encryptionKey.toString('base64') }), {
      db: db(), logStream: { write(line) { logs.push(line) } },
    })
    app.addHook('onRoute', function (options) { if (options.url === '/api/ws') wsApp = this })
    await app.ready()
  }, 60_000)
  beforeEach(async () => { await db().execute(sql`TRUNCATE users CASCADE`); logs.length = 0 })
  afterEach(async () => {
    for (const socket of wsApp.websocketServer.clients) socket.terminate()
    for (const socket of sockets) socket.terminate()
    sockets.clear()
    await vi.waitFor(() => expect(liveHub.size).toBe(0))
    vi.restoreAllMocks()
  })
  afterAll(async () => { await app?.close(); await testDb?.drop() })

  async function person() {
    const [user] = await db().insert(users).values({ login: `refresh${++sequence}`, firstName: 'Refresh', lastName: 'Test',
      passwordHash: 'existing-hash', totpEnabled: true, totpSecretEnc: encryptSecret(generateTotpSecret(), encryptionKey) }).returning()
    return user!
  }
  async function signIn(userId: string, now = new Date()) {
    return db().transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
      return createSession(tx, userId, metadata, key, now)
    })
  }
  const cookie = (credentials: WebSessionCredentials, access = true) => ({
    ...(access ? { [SESSION_COOKIE]: credentials.accessToken } : {}), [REFRESH_COOKIE]: credentials.refreshToken,
  })
  const me = (token: string) => app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: token } })
  const refresh = (credentials: WebSessionCredentials) => app.inject({ method: 'POST', url: '/api/auth/refresh',
    cookies: cookie(credentials), headers: { 'x-tm-session-epoch': epoch } })
  const rotate = (credentials: WebSessionCredentials, at = new Date()) => refreshWebSession(db(), key, { refreshToken: credentials.refreshToken }, () => at)
  function pair(result: Awaited<ReturnType<typeof refreshWebSession>>) {
    expect(result.kind).toBe('refreshed')
    if (result.kind !== 'refreshed') throw Error('Expected refreshed credentials')
    return result.credentials
  }
  const generations = (id: string) => db().select().from(webSessionTokens).where(eq(webSessionTokens.sessionId, id)).orderBy(webSessionTokens.generation)
  const actor = (id: string, credentials: WebSessionCredentials): RequestActor => ({ id, role: 'member', isAdmin: false, rights: [],
    sessionId: credentials.sessionId, webTokenId: credentials.webTokenId })

  it('issues 15-minute access, a 30-day absolute family and hashes only; access cannot bootstrap a refresh', async () => {
    const user = await person()
    const start = new Date()
    const initial = await signIn(user.id, start)
    expect(initial.accessExpiresAt.getTime() - start.getTime()).toBe(WEB_ACCESS_TTL_MS)
    expect(initial.expiresAt.getTime() - start.getTime()).toBe(30 * 24 * 60 * 60_000)
    expect((await me(initial.accessToken)).statusCode).toBe(200)
    expect((await me(initial.refreshToken)).statusCode).toBe(401)
    const row = (await generations(initial.sessionId))[0]!
    expect(row).toMatchObject({ generation: 0, usedAt: null, accessTokenHash: hashToken(initial.accessToken), refreshTokenHash: hashToken(initial.refreshToken) })
    const stored = JSON.stringify(await db().select().from(sessions)) + JSON.stringify(row)
    expect(stored).not.toContain(initial.accessToken)
    expect(stored).not.toContain(initial.refreshToken)
    const invalidCookies: Record<string, string>[] = [{}, { [SESSION_COOKIE]: initial.accessToken }, { [REFRESH_COOKIE]: initial.accessToken }, { [REFRESH_COOKIE]: 'wrong' }]
    for (const invalid of invalidCookies) {
      const result = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: invalid })
      expect(result.statusCode).toBe(401)
      expect(result.cookies).toEqual([])
    }
    expect(await generations(initial.sessionId)).toHaveLength(1)
  })

  it.each(['verify', 'invite', 'password'] as const)('starts both credential lifetimes after a 16-minute user-lock wait on %s', async entrance => {
    let userId: string
    let url: string
    let payload: object
    if (entrance === 'invite') {
      const created = await createUserWithInvite(db(), { login: `fresh${++sequence}`, firstName: 'Fresh', lastName: 'Invite' }, { createdBy: null, publicUrl: 'https://tasks.example.test' })
      userId = created.user.id
      const raw = new URL(created.inviteUrl).pathname.split('/').at(-1)!
      const info = await app.inject({ method: 'GET', url: `/api/invites/${raw}` })
      expect(info.statusCode).toBe(200)
      url = `/api/invites/${raw}/accept`
      payload = { password: 'a freshly issued strong password', code: totpCode(info.json().totpSecret, Date.now()), jobTitle: 'Сотрудник' }
    } else {
      const user = await person()
      userId = user.id
      const secret = decryptSecret(user.totpSecretEnc!, encryptionKey)
      if (entrance === 'verify') {
        url = '/api/auth/verify'
        payload = { challenge: createChallenge(user.id, user.passwordHash!, encryptionKey, Date.now()), code: totpCode(secret, Date.now()) }
      } else {
        const link = await createPasswordLink(db(), user.id, { createdBy: null, publicUrl: 'https://tasks.example.test' })
        url = `/api/auth/password/${new URL(link.inviteUrl).pathname.split('/').at(-1)!}`
        payload = { password: 'a freshly issued strong password', code: totpCode(secret, Date.now()) }
      }
    }
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId])
      const pending = observed(Promise.resolve(app.inject({ method: 'POST', url, payload })))
      await waitForLockWaiters(testDb, 1)
      // Validation is already in flight with its old clock; only issuance is advanced across the gate.
      const issuedAt = new Date(Date.now() + 16 * 60_000)
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(issuedAt)
      await locker.query('COMMIT')
      const response = await pending
      expect(response.statusCode).toBe(200)
      const access = response.cookies.find(value => value.name === SESSION_COOKIE)!
      const renewal = response.cookies.find(value => value.name === REFRESH_COOKIE)!
      expect(access.maxAge).toBe(15 * 60)
      expect(renewal.maxAge).toBe(30 * 24 * 60 * 60)
      const [row] = await db().select({ family: sessions, token: webSessionTokens }).from(webSessionTokens)
        .innerJoin(sessions, eq(sessions.id, webSessionTokens.sessionId)).where(eq(webSessionTokens.accessTokenHash, hashToken(access.value)))
      expect(row!.family.createdAt).toEqual(issuedAt)
      expect(row!.token.createdAt).toEqual(issuedAt)
      expect(row!.token.accessExpiresAt.getTime() - issuedAt.getTime()).toBe(WEB_ACCESS_TTL_MS)
      expect(row!.family.expiresAt.getTime() - issuedAt.getTime()).toBe(30 * 24 * 60 * 60_000)
      expect((await me(access.value)).statusCode).toBe(200)
    } finally { vi.useRealTimers(); await locker.query('ROLLBACK'); locker.release() }
  })

  it('serializes concurrent tabs into one rotation and identical grace credentials without moving the absolute limit', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    const results = await Promise.all(Array.from({ length: 8 }, () => rotate(initial)))
    const renewed = results.map(pair)
    expect(renewed.every(value => JSON.stringify(value) === JSON.stringify(renewed[0]))).toBe(true)
    expect(renewed[0]!.sessionId).toBe(initial.sessionId)
    expect(renewed[0]!.expiresAt).toEqual(initial.expiresAt)
    const rows = await generations(initial.sessionId)
    expect(rows.map(row => row.generation)).toEqual([0, 1])
    expect(rows[0]!.usedAt).toBeInstanceOf(Date)
    expect(rows[1]!.usedAt).toBeNull()
    expect((await me(initial.accessToken)).statusCode).toBe(200)
    expect((await me(renewed[0]!.accessToken)).statusCode).toBe(200)
    // Repeating an older refresh returns the latest generation, not an already superseded successor.
    const newest = pair(await rotate(renewed[0]!))
    expect(pair(await rotate(initial))).toEqual(newest)
  })

  it('keeps grace fixed at the first use and commits family-only revocation at its exact boundary', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    const other = await signIn(user.id)
    const start = new Date()
    const renewed = pair(await rotate(initial, start))
    expect(pair(await rotate(initial, new Date(start.getTime() + WEB_REFRESH_GRACE_MS - 1)))).toEqual(renewed)
    expect((await generations(initial.sessionId))[0]!.usedAt).toEqual(start)
    const denied = await rotate(initial, new Date(start.getTime() + WEB_REFRESH_GRACE_MS))
    expect(denied).toEqual({ kind: 'unauthorized', removedSessionIds: [initial.sessionId] })
    expect(await generations(initial.sessionId)).toEqual([])
    expect((await me(renewed.accessToken)).statusCode).toBe(401)
    expect((await me(other.accessToken)).statusCode).toBe(200)
    expect((await rotate(renewed)).kind).toBe('unauthorized')
  })

  it('returns only identity and two bounded HttpOnly cookies without creating a new PWA epoch', async () => {
    const initial = await signIn((await person()).id)
    const response = await refresh(initial)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ userId: initial.userId, sessionId: initial.sessionId })
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['x-tm-session-epoch']).toBeUndefined()
    expect(response.cookies.map(value => value.name).sort()).toEqual([REFRESH_COOKIE, SESSION_COOKIE].sort())
    const access = response.cookies.find(value => value.name === SESSION_COOKIE)!
    const renewal = response.cookies.find(value => value.name === REFRESH_COOKIE)!
    expect(access).toMatchObject({ httpOnly: true, path: '/', sameSite: 'Lax' })
    expect(renewal).toMatchObject({ httpOnly: true, path: '/api/auth', sameSite: 'Lax' })
    expect(access.maxAge).toBeGreaterThan(WEB_ACCESS_TTL_MS / 1000 - 5)
    expect(access.maxAge).toBeLessThanOrEqual(WEB_ACCESS_TTL_MS / 1000)
    expect(Date.parse(String(renewal.expires))).toBe(Math.floor(initial.expiresAt.getTime() / 1000) * 1000)
    const logged = logs.join('')
    for (const secret of [initial.accessToken, initial.refreshToken, access.value, renewal.value]) expect(logged).not.toContain(secret)
  })

  it('rejects access at 15 minutes, supports refresh until the fixed absolute limit and checks the exact expiry boundary', async () => {
    const user = await person()
    const initial = await signIn(user.id, new Date(Date.now() - WEB_ACCESS_TTL_MS - 1000))
    expect((await me(initial.accessToken)).statusCode).toBe(401)
    expect((await refresh(initial)).statusCode).toBe(200)
    const latest = (await generations(initial.sessionId)).at(-1)!
    expect(latest.accessExpiresAt.getTime()).toBeLessThanOrEqual(Date.now() + WEB_ACCESS_TTL_MS)
    const boundary = await rotate(initial, initial.expiresAt)
    expect(boundary.kind).toBe('unauthorized')
  })

  it('uses a strict 15-minute access boundary while the same family remains live', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    const proof = actor(user.id, initial)
    expect(await hasCurrentWebAccess(db(), proof, new Date(initial.accessExpiresAt.getTime() - 1))).toBe(true)
    expect(await hasCurrentWebAccess(db(), proof, initial.accessExpiresAt)).toBe(false)
    expect((await rotate(initial, new Date(initial.accessExpiresAt.getTime()))).kind).toBe('refreshed')
  })

  it('enforces hash, lifetime, ownership and one-current-generation constraints in the real database', async () => {
    const initial = await signIn((await person()).id)
    const [original] = await generations(initial.sessionId)
    const base = () => ({ id: randomUUID(), sessionId: initial.sessionId, generation: 1,
      accessTokenHash: hashToken(generateToken()), refreshTokenHash: hashToken(generateToken()),
      createdAt: original!.createdAt, accessExpiresAt: original!.accessExpiresAt, usedAt: original!.createdAt as Date | null })
    const rejected = async (values: ReturnType<typeof base>, code: string) => {
      try { await db().insert(webSessionTokens).values(values); throw Error('Expected storage rejection') }
      catch (error) { expect((error as { cause?: { code?: string } }).cause?.code).toBe(code) }
    }
    await rejected({ ...base(), generation: -1 }, '23514')
    await rejected({ ...base(), accessTokenHash: 'not-a-hash' }, '23514')
    await rejected({ ...base(), refreshTokenHash: 'not-a-hash' }, '23514')
    await rejected({ ...base(), accessExpiresAt: original!.createdAt }, '23514')
    await rejected({ ...base(), accessExpiresAt: new Date(original!.createdAt.getTime() + WEB_ACCESS_TTL_MS + 1) }, '23514')
    await rejected({ ...base(), usedAt: new Date(original!.createdAt.getTime() - 1) }, '23514')
    await rejected({ ...base(), sessionId: randomUUID() }, '23503')
    await rejected({ ...base(), generation: 0 }, '23505')
    await rejected({ ...base(), accessTokenHash: original!.accessTokenHash }, '23505')
    await rejected({ ...base(), refreshTokenHash: original!.refreshTokenHash }, '23505')
    await rejected({ ...base(), usedAt: null }, '23505')
    expect(await generations(initial.sessionId)).toEqual([original])
  })

  it('lazily upgrades legacy cookies without extending them and repeats bootstrap only within the original 30 seconds', async () => {
    const user = await person()
    const raw = generateToken()
    const start = new Date()
    const expiry = new Date(start.getTime() + 90_000)
    const [legacy] = await db().insert(sessions).values({ userId: user.id, tokenHash: hashToken(raw), expiresAt: expiry }).returning()
    expect((await me(raw)).statusCode).toBe(200)
    const result = pair(await refreshWebSession(db(), key, { legacyToken: raw }, () => start))
    expect(result.sessionId).toBe(legacy!.id)
    expect(result.expiresAt).toEqual(expiry)
    expect(result.accessExpiresAt).toEqual(expiry)
    expect((await me(raw)).statusCode).toBe(401)
    expect((await me(result.accessToken)).statusCode).toBe(200)
    const repeated = pair(await refreshWebSession(db(), key, { legacyToken: raw }, () => new Date(start.getTime() + 29_999)))
    expect(repeated).toEqual(result)
    expect(await refreshWebSession(db(), key, { legacyToken: raw }, () => new Date(start.getTime() + 30_000)))
      .toEqual({ kind: 'unauthorized', removedSessionIds: [] })
    expect(await generations(legacy!.id)).toHaveLength(1)
    expect((await rotate(result, expiry)).kind).toBe('unauthorized')
  })

  it.each(['/api/auth/logout', '/api/auth/logout-all'])('revokes using refresh when access has expired: %s', async url => {
    const user = await person()
    const initial = await signIn(user.id, new Date(Date.now() - WEB_ACCESS_TTL_MS - 1000))
    const other = await signIn(user.id)
    const response = await app.inject({ method: 'POST', url, cookies: cookie(initial, false) })
    expect(response.statusCode).toBe(204)
    expect(response.cookies.map(value => value.name).sort()).toEqual([REFRESH_COOKIE, SESSION_COOKIE].sort())
    expect(response.cookies.every(value => value.value === '')).toBe(true)
    expect(await generations(initial.sessionId)).toEqual([])
    expect((await rotate(initial)).kind).toBe('unauthorized')
    expect((await me(other.accessToken)).statusCode).toBe(url.endsWith('logout-all') ? 401 : 200)
  })

  it('does not authorize all-device logout with missing or forged refresh and keeps single-device logout idempotent', async () => {
    const initial = await signIn((await person()).id)
    for (const value of [undefined, 'wrong-refresh']) {
      const cookies: Record<string, string> = value ? { [REFRESH_COOKIE]: value } : {}
      expect((await app.inject({ method: 'POST', url: '/api/auth/logout-all', cookies })).statusCode).toBe(401)
      expect((await app.inject({ method: 'POST', url: '/api/auth/logout', cookies })).statusCode).toBe(204)
    }
    expect((await me(initial.accessToken)).statusCode).toBe(200)
  })

  it.each([false, true])('refuses mixed-family cookies even when access is expired=%s, without altering either family', async expired => {
    const first = await person()
    const second = await person()
    const initial = await signIn(first.id, expired ? new Date(Date.now() - WEB_ACCESS_TTL_MS - 1000) : new Date())
    // Include another generation in the history: a superseded access cookie is still a known identity.
    const successor = pair(await rotate(initial))
    const foreign = await signIn(second.id)
    const before = [await generations(initial.sessionId), await generations(foreign.sessionId)]
    const response = await app.inject({ method: 'POST', url: '/api/auth/refresh',
      cookies: { [SESSION_COOKIE]: initial.accessToken, [REFRESH_COOKIE]: foreign.refreshToken } })
    expect(response.statusCode).toBe(401)
    expect(response.cookies).toEqual([])
    expect([await generations(initial.sessionId), await generations(foreign.sessionId)]).toEqual(before)
    expect((await me(successor.accessToken)).statusCode).toBe(200)
    expect((await me(foreign.accessToken)).statusCode).toBe(200)
  })

  it('refuses two families of the same user and refuses a known legacy cookie paired with another refresh', async () => {
    const user = await person()
    const first = await signIn(user.id)
    const second = await signIn(user.id)
    const legacyToken = generateToken()
    await db().insert(sessions).values({ userId: user.id, tokenHash: hashToken(legacyToken), expiresAt: new Date(Date.now() + 60_000) })
    for (const token of [first.accessToken, legacyToken]) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { [SESSION_COOKIE]: token, [REFRESH_COOKIE]: second.refreshToken } })
      expect(response.statusCode).toBe(401)
      expect(response.cookies).toEqual([])
    }
    expect(await generations(first.sessionId)).toHaveLength(1)
    expect(await generations(second.sessionId)).toHaveLength(1)
    expect((await me(legacyToken)).statusCode).toBe(200)
  })

  it.each(['/api/auth/logout', '/api/auth/logout-all'])('does not revoke or clear mixed-family credentials through %s', async url => {
    const first = await signIn((await person()).id, new Date(Date.now() - WEB_ACCESS_TTL_MS - 1000))
    const second = await signIn((await person()).id)
    const response = await app.inject({ method: 'POST', url, cookies: { [SESSION_COOKIE]: first.accessToken, [REFRESH_COOKIE]: second.refreshToken } })
    expect(response.statusCode).toBe(401)
    expect(response.cookies).toEqual([])
    expect(await generations(first.sessionId)).toHaveLength(1)
    expect(await generations(second.sessionId)).toHaveLength(1)
    expect((await me(second.accessToken)).statusCode).toBe(200)
  })

  it('uses optional expected identity as a restriction with missing access, never as an authorization credential', async () => {
    const initial = await signIn((await person()).id)
    const other = await signIn(initial.userId)
    for (const headers of [{ 'x-tm-expected-user': randomUUID() }, { 'x-tm-expected-session': other.sessionId }]) {
      const denied = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: cookie(initial, false), headers })
      expect(denied.statusCode).toBe(401)
      expect(denied.cookies).toEqual([])
    }
    expect(await generations(initial.sessionId)).toHaveLength(1)
    const headers = { 'x-tm-expected-user': initial.userId, 'x-tm-expected-session': initial.sessionId }
    const unproven = await app.inject({ method: 'POST', url: '/api/auth/refresh', headers })
    expect(unproven.statusCode).toBe(401)
    expect(unproven.cookies).toEqual([])
    const response = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: cookie(initial, false), headers })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ userId: initial.userId, sessionId: initial.sessionId })
    expect((await me(other.accessToken)).statusCode).toBe(200)
  })

  it.each(['x-tm-expected-user', 'x-tm-expected-session'])('rejects a malformed %s without changing cookies or rotating', async name => {
    const initial = await signIn((await person()).id)
    const denied = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: cookie(initial), headers: { [name]: 'not-a-uuid' } })
    expect(denied.statusCode).toBe(400)
    expect(denied.cookies).toEqual([])
    expect(await generations(initial.sessionId)).toHaveLength(1)
    expect((await me(initial.accessToken)).statusCode).toBe(200)
  })

  it('does not fall back to legacy bootstrap when a refresh cookie is present but invalid, or revive a revoked family', async () => {
    const user = await person()
    const raw = generateToken()
    const [legacy] = await db().insert(sessions).values({ userId: user.id, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + 60_000) }).returning()
    for (const value of ['invalid', '']) {
      const invalid = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { [SESSION_COOKIE]: raw, [REFRESH_COOKIE]: value } })
      expect(invalid.statusCode).toBe(401)
      expect(invalid.cookies).toEqual([])
    }
    expect(await generations(legacy!.id)).toEqual([])
    expect((await me(raw)).statusCode).toBe(200)
    const initial = await signIn(user.id)
    await db().delete(sessions).where(eq(sessions.id, initial.sessionId))
    const revoked = await refresh(initial)
    expect(revoked.statusCode).toBe(401)
    expect(revoked.cookies).toEqual([])
    expect(await generations(initial.sessionId)).toEqual([])
    expect((await me(raw)).statusCode).toBe(200)
  })

  it('rejects disabled accounts for access, refresh and refresh-authorized all-device logout', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id))
    expect((await me(initial.accessToken)).statusCode).toBe(401)
    expect((await refresh(initial)).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout-all', cookies: cookie(initial) })).statusCode).toBe(401)
    expect(await generations(initial.sessionId)).toHaveLength(1)
  })

  it('rechecks the actual access generation after waiting for the user lock; a family alone cannot authorize writes', async () => {
    const user = await person()
    const initial = await signIn(user.id, new Date(Date.now() - WEB_ACCESS_TTL_MS + 60_000))
    const old = actor(user.id, initial)
    await expect(db().transaction(tx => currentActor(tx, { ...old, webTokenId: undefined }))).rejects.toMatchObject({ status: 401 })
    const other = await signIn(user.id)
    await expect(db().transaction(tx => currentActor(tx, { ...old, webTokenId: other.webTokenId }))).rejects.toMatchObject({ status: 401 })
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id])
      const pending = observed(db().transaction(tx => currentActor(tx, old)))
      await waitForLockWaiters(testDb, 1)
      await locker.query("UPDATE web_session_tokens SET access_expires_at=now()-interval '1 second' WHERE id=$1", [initial.webTokenId])
      await locker.query('COMMIT')
      await expect(pending).rejects.toMatchObject({ status: 401 })
      expect((await db().select().from(sessions).where(eq(sessions.id, initial.sessionId)))[0]!.expiresAt > new Date()).toBe(true)
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it.each(['user', 'email advisory'])('email rechecks access after waiting for the %s lock', async barrier => {
    const user = await person()
    const initial = await signIn(user.id, new Date(Date.now() - WEB_ACCESS_TTL_MS + 60_000))
    const send = vi.fn(async () => {})
    const service = new RecoveryEmailService(db(), { send }, 'https://tasks.example.test', encryptionKey)
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      if (barrier === 'user') await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id])
      else await locker.query('SELECT pg_advisory_xact_lock(2026111040)')
      const pending = observed(service.request({ actor: actor(user.id, initial), ip: null }, { email: 'fresh@example.test', recoveryCode: 'unused-code' }))
      await waitForLockWaiters(testDb, 1)
      await locker.query("UPDATE web_session_tokens SET access_expires_at=now()-interval '1 second' WHERE id=$1", [initial.webTokenId])
      await locker.query('COMMIT')
      await expect(pending).rejects.toMatchObject({ status: 401 })
      expect(send).not.toHaveBeenCalled()
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it('refresh waiting behind canonical revocation cannot recreate a family or invalidate a subsequent successful login', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    let fresh!: WebSessionCredentials
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id])
      const pending = observed(rotate(initial))
      await waitForLockWaiters(testDb, 1)
      await locker.query('DELETE FROM sessions WHERE user_id=$1', [user.id])
      await locker.query('COMMIT')
      fresh = await signIn(user.id)
      expect(await pending).toEqual({ kind: 'unauthorized', removedSessionIds: [] })
    } finally { await locker.query('ROLLBACK'); locker.release() }
    expect((await me(fresh.accessToken)).statusCode).toBe(200)
    expect(await generations(initial.sessionId)).toEqual([])
  })

  it('rotation before revocation is removed through the same cascade and cannot survive via a successor refresh', async () => {
    const user = await person()
    const initial = await signIn(user.id)
    const renewed = pair(await rotate(initial))
    const removed = await db().transaction(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')
      return closeWebSessions(tx, user.id)
    })
    expect(removed).toEqual([initial.sessionId])
    expect(await generations(initial.sessionId)).toEqual([])
    expect((await rotate(renewed)).kind).toBe('unauthorized')
  })

  it.each(['revoke-sessions', 'invite', 'disable'])('revokes every new-format generation through the existing administrative %s path', async operation => {
    const company = await createCompany(testDb, app)
    const initial = await signIn(company.ids.e2)
    const successor = pair(await rotate(initial))
    const response = await company.call('adm', 'POST', `/api/users/${company.ids.e2}/${operation}`)
    expect(response.statusCode).toBe(operation === 'revoke-sessions' ? 204 : 200)
    expect(await generations(initial.sessionId)).toEqual([])
    expect((await rotate(initial)).kind).toBe('unauthorized')
    expect((await rotate(successor)).kind).toBe('unauthorized')
    expect((await me(successor.accessToken)).statusCode).toBe(401)
  })

  it('keeps an existing WS on stable family identity across rotation, and reuse closes only that family after commit', async () => {
    const user = await person()
    const initial = await signIn(user.id, new Date(Date.now() - 120_000))
    const other = await signIn(user.id)
    const connect = async (access: string) => {
      const socket = await wsApp.injectWS('/api/ws', { headers: { cookie: `${SESSION_COOKIE}=${access}` } })
      sockets.add(socket)
      return socket
    }
    const socket = await connect(initial.accessToken)
    const kept = await connect(other.accessToken)
    await vi.waitFor(() => expect(liveHub.size).toBe(2))
    const start = new Date(Date.now() - 31_000)
    pair(await rotate(initial, start))
    expect(socket.readyState).toBe(socket.OPEN)
    // Access expiry does not turn an already-open family channel into a periodic forced logout.
    await db().update(webSessionTokens).set({ accessExpiresAt: new Date(Date.now() - 1) }).where(eq(webSessionTokens.id, initial.webTokenId))
    expect(socket.readyState).toBe(socket.OPEN)
    const closed = once(socket, 'close')
    const response = await refresh(initial)
    expect(response.statusCode).toBe(401)
    expect((await closed)[0]).toBe(SESSION_ENDED_CODE)
    expect(await generations(initial.sessionId)).toEqual([])
    expect(kept.readyState).toBe(kept.OPEN)
    expect((await me(other.accessToken)).statusCode).toBe(200)
  })
})
