import { randomBytes } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { encryptSecret, generateRecoveryCodes, generateTotpSecret, hashPassword, hashToken, totpCode, totpStep, validatePasswordPolicy, verifyPassword } from '../../auth'
import { webTokenKey } from '../../auth/web-tokens'
import { loadConfig } from '../../config'
import { adminJournal, loginAttempts, mcpKeys, passwordRecoveryRequests, pushSubscriptions, recoveryCodes, recoveryEmails, sessions, telegramLinks, users, webSessionTokens } from '../../db/schema'
import { SESSION_COOKIE, type RequestActor } from '../../http/session'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { createChallenge } from './challenge'
import { OwnPasswordInput, OwnPasswordService } from './own-password'
import { createSession } from './service'
import { refreshWebSession } from './web-refresh'

const key = randomBytes(32), webKey = webTokenKey(key)
const oldPassword = 'current private password', newPassword = 'replacement private password'
const meta = { userAgent: 'own-password-test', ip: '127.0.0.1' }

describe('own password input and shared policy', () => {
  it('rejects foreign targets and both factors while allowing account-dependent no-factor input', () => {
    expect(OwnPasswordInput.safeParse({ currentPassword: oldPassword, newPassword }).success).toBe(true)
    expect(OwnPasswordInput.safeParse({ currentPassword: oldPassword, newPassword, userId: 'foreign' }).success).toBe(false)
    expect(OwnPasswordInput.safeParse({ currentPassword: oldPassword, newPassword, code: '123456', recoveryCode: 'backup' }).success).toBe(false)
    expect(OwnPasswordInput.safeParse({ currentPassword: oldPassword, newPassword, code: '' }).success).toBe(false)
  })
  it('keeps the existing10–256 code point policy including emoji', () => {
    expect(validatePasswordPolicy('😀'.repeat(9))).toContain('too_short')
    expect(validatePasswordPolicy('😀'.repeat(10))).toEqual([])
    expect(validatePasswordPolicy('😀'.repeat(256))).toEqual([])
    expect(validatePasswordPolicy('😀'.repeat(257))).toContain('too_long')
  })
})

describe.skipIf(!TEST_DATABASE_URL)('authenticated own password on private Postgres5433', { timeout: 60_000 }, () => {
  let testDb: TestDb, app: FastifyInstance, passwordHash: string, sequence = 0
  const db = () => testDb.db
  const logs: string[] = []
  beforeAll(async () => {
    testDb = await createTestDb()
    passwordHash = await hashPassword(oldPassword)
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: key.toString('base64') }), { db: db(), logStream: { write: line => { logs.push(line) } } })
    await app.ready()
  }, 60_000)
  beforeEach(async () => { await db().execute(sql`TRUNCATE users CASCADE`); await db().delete(loginAttempts); await db().delete(passwordRecoveryRequests); logs.length = 0 })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
  afterAll(async () => { await app?.close(); await testDb?.drop() })

  async function person(totpEnabled = true) {
    const secret = generateTotpSecret(), login = `ownpwd${++sequence}`
    const [user] = await db().insert(users).values({ login, firstName: 'Own', lastName: 'Password', passwordHash, totpEnabled, totpSecretEnc: encryptSecret(secret, key) }).returning()
    const credentials = await db().transaction(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user!.id)).for('update')
      return createSession(tx, user!.id, meta, webKey)
    })
    const recovery = generateRecoveryCodes(4)
    await db().insert(recoveryCodes).values(recovery.hashes.map(codeHash => ({ userId: user!.id, codeHash })))
    const [token] = await db().select().from(webSessionTokens).where(eq(webSessionTokens.sessionId, credentials.sessionId))
    const actor: RequestActor = { id: user!.id, role: 'member', isAdmin: false, rights: [], sessionId: credentials.sessionId, webTokenId: token!.id }
    return { user: user!, secret, credentials, codes: recovery.codes, actor }
  }
  type Person = Awaited<ReturnType<typeof person>>
  const factor = (p: Person) => ({ recoveryCode: p.codes[0]! })
  const body = (p: Person) => ({ currentPassword: oldPassword, newPassword, ...factor(p) })
  const change = (p: Person, input: object = body(p)) => app.inject({ method: 'POST', url: '/api/auth/own-password', cookies: { [SESSION_COOKIE]: p.credentials.accessToken }, payload: input })
  const getUser = async (p: Person) => (await db().select().from(users).where(eq(users.id, p.user.id)))[0]!
  const getSessions = (p: Person) => db().select().from(sessions).where(eq(sessions.userId, p.user.id))
  async function assertUnchanged(p: Person) {
    expect((await getUser(p)).passwordHash).toBe(passwordHash)
    expect((await getUser(p)).totpLastStep).toBeNull()
    expect(await getSessions(p)).toHaveLength(1)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(4)
  }

  it('provides own status only, no-store, and rejects unauthenticated access', async () => {
    const p = await person()
    const result = await app.inject({ method: 'GET', url: '/api/auth/own-password', cookies: { [SESSION_COOKIE]: p.credentials.accessToken } })
    expect(result.statusCode).toBe(200); expect(result.json()).toEqual({ passwordSet: true, totpEnabled: true })
    expect(result.headers['cache-control']).toBe('no-store'); expect(result.headers['set-cookie']).toBeUndefined()
    expect((await app.inject({ method: 'GET', url: '/api/auth/own-password' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/auth/own-password', payload: body(p) })).statusCode).toBe(401)
  })
  it.each(['code', 'backup'] as const)('changes password using %s, preserves2FA/Telegram/MCP and revokes every web family plus pending email proofs', async which => {
    const p = await person(), other = await person()
    const second = await db().transaction(async tx => { await tx.select().from(users).where(eq(users.id, p.user.id)).for('update'); return createSession(tx, p.user.id, meta, webKey) })
    const email = `${p.user.login}@example.test`
    await db().insert(recoveryEmails).values({ userId: p.user.id, email, verifiedAt: new Date() })
    await db().insert(passwordRecoveryRequests).values({ emailHash: hashToken(email) }) // unstarted SMTP reservation
    await db().insert(telegramLinks).values({ userId: p.user.id, chatId: 900000 + sequence })
    await db().insert(mcpKeys).values({ userId: p.user.id, keyHash: hashToken('mcp-private'), label: 'retained' })
    await db().insert(pushSubscriptions).values({ userId: p.user.id, endpoint: `https://push.test/${sequence}`, p256dh: 'private-push', auth: 'private-auth' })
    const close = vi.spyOn(liveHub, 'closeSessions')
    const result = await change(p, { currentPassword: oldPassword, newPassword, ...(which === 'code' ? { code: totpCode(p.secret, Date.now()) } : factor(p)) })
    expect(result.statusCode, result.body).toBe(200)
    expect(result.json()).toEqual({ ok: true, reauthenticationRequired: true })
    expect(result.headers['set-cookie']).toBeUndefined(); expect(result.headers['cache-control']).toBe('no-store')
    expect(close).toHaveBeenCalledOnce(); expect(new Set(close.mock.calls[0]![0])).toEqual(new Set([p.credentials.sessionId, second.sessionId]))
    const user = await getUser(p)
    expect(await verifyPassword(user.passwordHash!, newPassword)).toBe(true); expect(await verifyPassword(user.passwordHash!, oldPassword)).toBe(false)
    expect(user.totpEnabled).toBe(true); expect(user.totpSecretEnc).toBe(p.user.totpSecretEnc)
    expect(user.lastLoginAt).toEqual(p.user.lastLoginAt)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(which === 'code' ? 4 : 3)
    expect(await db().select().from(telegramLinks).where(eq(telegramLinks.userId, p.user.id))).toHaveLength(1)
    expect((await db().select().from(mcpKeys).where(eq(mcpKeys.userId, p.user.id)))[0]!.revokedAt).toBeNull()
    expect(await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, p.user.id))).toHaveLength(0)
    expect((await db().select().from(passwordRecoveryRequests).where(eq(passwordRecoveryRequests.emailHash, hashToken(email))))[0]!.invalidatedAt).not.toBeNull()
    expect(await getSessions(p)).toHaveLength(0); expect(await getSessions(other)).toHaveLength(1)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: p.credentials.accessToken } })).statusCode).toBe(401)
    expect((await refreshWebSession(db(), webKey, { refreshToken: p.credentials.refreshToken })).kind).toBe('unauthorized')
    const [entry] = await db().select().from(adminJournal).where(and(eq(adminJournal.actorId, p.user.id), eq(adminJournal.action, 'user_sessions_revoked')))
    expect(entry!.basis).toContain('самостоятельная смена пароля'); expect(entry!.before).toBeNull(); expect(entry!.after).toBeNull()
    const serialized = logs.join('') + JSON.stringify(entry)
    for (const secret of [oldPassword, newPassword, p.secret, p.codes[0]!, p.credentials.accessToken, p.credentials.refreshToken]) expect(serialized).not.toContain(secret)
  })
  it('accepts an active account without2FA only without an unexpected factor', async () => {
    const p = await person(false)
    expect((await change(p)).statusCode).toBe(400); await assertUnchanged(p)
    const result = await change(p, { currentPassword: oldPassword, newPassword })
    expect(result.statusCode, result.body).toBe(200); expect((await getUser(p)).totpEnabled).toBe(false)
  })
  it.each(['missing', 'both', 'foreign', 'short', 'long', 'login'] as const)('rejects %s input without consuming a factor', async kind => {
    const p = await person()
    const input = kind === 'missing' ? { currentPassword: oldPassword, newPassword }
      : kind === 'both' ? { ...body(p), code: '123456' }
      : kind === 'foreign' ? { ...body(p), userId: p.user.id }
      : { ...body(p), newPassword: kind === 'short' ? 'short' : kind === 'long' ? '😀'.repeat(257) : ` ${p.user.login.toUpperCase()} ` }
    const result = await change(p, input)
    expect(result.statusCode, result.body).toBe(400); expect(result.json().error).toBe(['short', 'long', 'login'].includes(kind) ? 'weak_password' : 'validation')
    await assertUnchanged(p)
    expect(await db().select().from(loginAttempts)).toHaveLength(0)
  })
  it.each(['password', 'factor'] as const)('commits only throttle attempts for wrong %s and keeps the active session', async wrong => {
    const p = await person()
    const result = await change(p, wrong === 'password' ? { ...body(p), currentPassword: 'incorrect-password' } : { currentPassword: oldPassword, newPassword, recoveryCode: 'invalid-backup' })
    expect(result.statusCode).toBe(400); expect(result.json().error).toBe(wrong === 'password' ? 'invalid_credentials' : 'invalid_code')
    await assertUnchanged(p)
    expect(await db().select().from(loginAttempts)).toMatchObject([{ login: p.user.login, success: false }])
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: p.credentials.accessToken } })).statusCode).toBe(200)
  })
  it('enforces existing throttle without consuming a factor', async () => {
    const p = await person()
    await db().insert(loginAttempts).values(Array.from({ length: 10 }, () => ({ login: p.user.login, ip: meta.ip, success: false })))
    const result = await change(p)
    expect(result.statusCode).toBe(429); expect(result.json().retryAfterMs).toBeGreaterThan(0); await assertUnchanged(p)
  })
  it('rejects invalid and replayed TOTP without weakening its existing replay boundary', async () => {
    const p = await person(), now = Date.now()
    const valid = [-1, 0, 1].map(step => totpCode(p.secret, now + step * 30_000))
    let invalid = '000000'
    for (let n = 0; valid.includes(invalid); n++) invalid = String(n + 1).padStart(6, '0')
    const wrong = await change(p, { currentPassword: oldPassword, newPassword, code: invalid })
    expect(wrong.statusCode).toBe(400); expect(wrong.json().error).toBe('invalid_code'); await assertUnchanged(p)
    await db().update(users).set({ totpLastStep: totpStep(Date.now()) + 1 }).where(eq(users.id, p.user.id))
    const replay = await change(p, { currentPassword: oldPassword, newPassword, code: totpCode(p.secret, Date.now()) })
    expect(replay.statusCode).toBe(400); expect(replay.json().error).toBe('invalid_code')
    expect((await getUser(p)).passwordHash).toBe(passwordHash); expect(await getSessions(p)).toHaveLength(1)
  })
  it.each(['expiry', 'throttle'] as const)('rechecks fresh %s after waiting for the account lock', async condition => {
    const p = await person(), held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const pending = observed(Promise.resolve(change(p)))
    try {
      await waitForLockWaiters(testDb, 1)
      if (condition === 'expiry') await db().update(webSessionTokens).set({ createdAt: new Date(Date.now() - 120_000), accessExpiresAt: new Date(Date.now() - 1000) }).where(eq(webSessionTokens.sessionId, p.credentials.sessionId))
      else await db().insert(loginAttempts).values(Array.from({ length: 10 }, () => ({ login: p.user.login, ip: meta.ip, success: false })))
    } finally { await held.release() }
    expect((await pending).statusCode).toBe(condition === 'expiry' ? 401 : 429)
    await assertUnchanged(p)
  })
  it('rejects no-password, disabled, revoked and expired sessions', async () => {
    const p = await person()
    await db().update(users).set({ passwordHash: null }).where(eq(users.id, p.user.id))
    expect((await change(p)).statusCode).toBe(403)
    await db().update(users).set({ passwordHash, disabledAt: new Date() }).where(eq(users.id, p.user.id))
    expect((await change(p)).statusCode).toBe(401)
    await db().update(users).set({ disabledAt: null }).where(eq(users.id, p.user.id))
    await db().update(webSessionTokens).set({ createdAt: new Date(Date.now() - 120_000), accessExpiresAt: new Date(Date.now() - 1000) }).where(eq(webSessionTokens.sessionId, p.credentials.sessionId))
    expect((await change(p)).statusCode).toBe(401)
    await db().delete(sessions).where(eq(sessions.userId, p.user.id))
    await expect(new OwnPasswordService(db(), key).change(p.actor, body(p), meta.ip)).rejects.toMatchObject({ status: 401 })
  })
  it('returns unavailable for missing/wrong encryption config without changing credentials', async () => {
    const p = await person()
    for (const badKey of [null, randomBytes(32)]) await expect(new OwnPasswordService(db(), badKey).change(p.actor, body(p), meta.ip)).rejects.toMatchObject({ status: 503, body: { error: 'unavailable' } })
    await assertUnchanged(p)
  })
  it('rolls back password, factor, sessions and recovery invalidation when journal write fails', async () => {
    const p = await person(), email = `${p.user.login}@example.test`
    await db().insert(recoveryEmails).values({ userId: p.user.id, email, verifiedAt: new Date() })
    await db().insert(passwordRecoveryRequests).values({ emailHash: hashToken(email) })
    await db().execute(sql`CREATE FUNCTION own_password_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test atomic rollback'; END $$`)
    await db().execute(sql`CREATE TRIGGER own_password_test_fail BEFORE INSERT ON admin_journal FOR EACH ROW EXECUTE FUNCTION own_password_test_fail()`)
    try {
      expect((await change(p)).statusCode).toBe(503); await assertUnchanged(p)
      expect((await db().select().from(passwordRecoveryRequests))[0]!.invalidatedAt).toBeNull()
    } finally {
      await db().execute(sql`DROP TRIGGER own_password_test_fail ON admin_journal`)
      await db().execute(sql`DROP FUNCTION own_password_test_fail()`)
    }
  })
  it('serializes duplicate changes: one success and one revoked actor, no second password effect', async () => {
    const p = await person(), held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const first = observed(Promise.resolve(change(p)))
    let second: typeof first | undefined
    try {
      await waitForLockWaiters(testDb, 1)
      second = observed(Promise.resolve(change(p))); await waitForLockWaiters(testDb, 2)
    } finally { await held.release() }
    expect((await first).statusCode).toBe(200); expect((await second!).statusCode).toBe(401)
    expect(await getSessions(p)).toHaveLength(0)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(3)
  })
  it.each(['change-first', 'refresh-first'] as const)('serializes refresh race %s and leaves no old family alive', async order => {
    const p = await person(), held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const runRefresh = () => observed(refreshWebSession(db(), webKey, { refreshToken: p.credentials.refreshToken }))
    let changing: Promise<Awaited<ReturnType<typeof change>>> | undefined, refreshing: ReturnType<typeof runRefresh> | undefined
    try {
      if (order === 'change-first') changing = observed(Promise.resolve(change(p))); else refreshing = runRefresh()
      await waitForLockWaiters(testDb, 1)
      if (order === 'change-first') refreshing = runRefresh(); else changing = observed(Promise.resolve(change(p)))
      await waitForLockWaiters(testDb, 2)
    } finally { await held.release() }
    expect((await changing!).statusCode).toBe(200)
    const refreshed = await refreshing!
    expect(refreshed.kind).toBe(order === 'change-first' ? 'unauthorized' : 'refreshed')
    expect(await getSessions(p)).toHaveLength(0)
    if (refreshed.kind === 'refreshed') expect((await refreshWebSession(db(), webKey, { refreshToken: refreshed.credentials.refreshToken })).kind).toBe('unauthorized')
  })
  it.each(['change-first', 'login-first'] as const)('serializes an already-issued login challenge %s', async order => {
    const p = await person(), challenge = createChallenge(p.user.id, passwordHash, key)
    const held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const runChange = () => observed(Promise.resolve(change(p, { currentPassword: oldPassword, newPassword, code: totpCode(p.secret, Date.now()) })))
    const runLogin = () => observed(Promise.resolve(app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challenge, recoveryCode: p.codes[1] } })))
    let changing: ReturnType<typeof runChange> | undefined, login: ReturnType<typeof runLogin> | undefined
    try {
      if (order === 'change-first') changing = runChange(); else login = runLogin()
      await waitForLockWaiters(testDb, 1)
      if (order === 'change-first') login = runLogin(); else changing = runChange()
      await waitForLockWaiters(testDb, 2)
    } finally { await held.release() }
    expect((await changing!).statusCode).toBe(200)
    expect((await login!).statusCode).toBe(order === 'change-first' ? 401 : 200)
    expect(await getSessions(p)).toHaveLength(0)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: p.user.login, password: oldPassword } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: p.user.login, password: newPassword } })).statusCode).toBe(200)
  })
})
