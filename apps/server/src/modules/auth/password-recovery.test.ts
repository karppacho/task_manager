import { randomBytes } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { decryptSecret, encryptSecret, generateRecoveryCodes, generateTotpSecret, hashPassword, hashToken, totpCode, verifyPassword } from '../../auth'
import { WEB_ACCESS_TTL_MS, webTokenKey } from '../../auth/web-tokens'
import { loadConfig } from '../../config'
import { adminJournal, emailVerifications, invites, loginAttempts, mcpKeys, passwordRecoveryRequests as requests,
  pushSubscriptions, recoveryCodes, recoveryEmails, sessions, telegramLinks, users, webSessionTokens } from '../../db/schema'
import { REFRESH_COOKIE, SESSION_COOKIE } from '../../http/session'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { RecoveryEmailService } from '../email/service'
import type { EmailTransport } from '../email/transport'
import { changePasswordByLink, createPasswordLink } from './password-link'
import { PASSWORD_RECOVERY_EMAIL_LIMIT, PASSWORD_RECOVERY_IP_LIMIT, PASSWORD_RECOVERY_MAX_FAILURES,
  PASSWORD_RECOVERY_RESERVATION_LOCK, PASSWORD_RECOVERY_TTL_MS, PasswordRecoveryService } from './password-recovery'
import { PasswordRecoveryQueue } from './password-recovery-queue'
import { closeAllEntrances, createSession, resetAccessAndInvite, type Tx } from './service'
import { hasCurrentWebAccess, refreshWebSession } from './web-refresh'

const key = randomBytes(32)
const webKey = webTokenKey(key)
const publicUrl = 'https://tasks.example.test'
const password = 'a new recovery passphrase'
const meta = { userAgent: 'recovery-test', ip: '127.0.0.1' }
type Message = Parameters<EmailTransport['send']>[0]
type Person = Awaited<ReturnType<typeof makePerson>>
let testDb: TestDb
let sequence = 0
const db = () => testDb.db

async function makePerson() {
  const secret = generateTotpSecret()
  const login = `recover${++sequence}`
  const [user] = await db().insert(users).values({ login, firstName: 'Recovery', lastName: 'Test',
    passwordHash: 'existing-password-hash', totpEnabled: true, totpSecretEnc: encryptSecret(secret, key) }).returning()
  const credentials = await db().transaction(async tx => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, user!.id)).for('update')
    return createSession(tx, user!.id, meta, webKey)
  })
  const recovery = generateRecoveryCodes(16)
  await db().insert(recoveryCodes).values(recovery.hashes.map(codeHash => ({ userId: user!.id, codeHash })))
  const email = `${login}@example.test`
  await db().insert(recoveryEmails).values({ userId: user!.id, email, verifiedAt: new Date(Date.now() - 1000) })
  return { user: user!, secret, credentials, email, codes: recovery.codes }
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
function wrongCode(secret: string) {
  const valid = [-1, 0, 1].map(step => totpCode(secret, Date.now() + step * 30_000))
  for (let n = 0; ; n++) { const code = String(n).padStart(6, '0'); if (!valid.includes(code)) return code }
}

describe.skipIf(!TEST_DATABASE_URL)('confirmed email password recovery on private Postgres5433', { timeout: 60_000 }, () => {
  let app: FastifyInstance
  let service: PasswordRecoveryService
  const sent: Message[] = []
  const logs: string[] = []
  const send = vi.fn(async (message: Message) => { sent.push(message) })
  const owned = new Set<PasswordRecoveryQueue>()
  const config = loadConfig({ NODE_ENV: 'test', PUBLIC_URL: publicUrl, TOTP_ENCRYPTION_KEY: key.toString('base64') })
  function createService(transport: EmailTransport | null = { send }, queue = new PasswordRecoveryQueue(), hashNewPassword?: typeof hashPassword) {
    owned.add(queue)
    return new PasswordRecoveryService(db(), transport, publicUrl, key, webKey, queue, hashNewPassword)
  }
  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(config, { db: db(), emailTransport: { send }, logStream: { write: line => { logs.push(line) } } })
    await app.ready()
  }, 60_000)
  beforeEach(async () => {
    await db().delete(requests)
    await db().delete(loginAttempts)
    await db().delete(emailVerifications)
    sent.length = 0
    logs.length = 0
    send.mockReset().mockImplementation(async message => { sent.push(message) })
    service = createService()
  })
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const queue of owned) await queue.close(); owned.clear() })
  afterAll(async () => { await app?.close(); await testDb?.drop() })
  const call = (route: string, payload: object) => app.inject({ method: 'POST', url: `/api/auth/password-recovery/${route}`, payload })
  const rawToken = (index = sent.length - 1) => new URLSearchParams(new URL(sent[index]!.text.match(/https:\/\/\S+/)![0]).hash.slice(1)).get('token')!
  async function issue(p: Person) {
    expect(await service.request(p.email, null)).toEqual({ accepted: true })
    await service.queue.drain()
    expect(sent.length).toBeGreaterThan(0)
    return rawToken()
  }
  const factor = (p: Person) => ({ recoveryCode: p.codes.shift()! })
  const proof = async (p: Person) => (await db().select().from(requests).where(eq(requests.emailHash, hashToken(p.email))).orderBy(desc(requests.id)))[0]!
  async function age(p: Person) {
    await db().update(requests).set({ createdAt: new Date(Date.now() - 61_000) }).where(eq(requests.emailHash, hashToken(p.email)))
  }
  async function lockPerson(p: Person, action: (tx: Tx) => Promise<unknown>) {
    await db().transaction(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, p.user.id)).for('update')
      await action(tx)
    })
  }

  it('returns generic202 before a stalled SMTP, identical to unknown, unverified and disabled requests', async () => {
    const p = await makePerson()
    const unverified = await makePerson()
    await db().delete(recoveryEmails).where(eq(recoveryEmails.userId, unverified.user.id))
    await db().update(users).set({ email: unverified.email }).where(eq(users.id, unverified.user.id))
    const disabled = await makePerson()
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, disabled.user.id))
    const stalled = gate()
    const started = gate()
    send.mockImplementation(async message => { sent.push(message); started.release(); await stalled.promise })
    try {
      for (const email of [p.email.toUpperCase(), 'unknown@example.test', unverified.email, disabled.email]) {
        const result = await call('request', { email })
        expect(result.statusCode, result.body).toBe(202)
        expect(result.json()).toEqual({ accepted: true })
        expect(result.headers['cache-control']).toBe('no-store')
        expect(result.cookies).toEqual([])
      }
      await started.promise
      expect(sent).toHaveLength(1)
      const rows = await db().select().from(requests)
      expect(rows).toHaveLength(4)
      expect(rows.filter(row => row.userId !== null)).toHaveLength(1)
      expect(JSON.stringify(rows)).not.toContain(p.email)
      expect(JSON.stringify(rows)).not.toContain(rawToken())
      expect((await call('inspect', { token: rawToken() })).statusCode).toBe(410)
    } finally { stalled.release() }
    // Closing the app in afterAll drains its worker; no detached job survives the test.
    await vi.waitFor(async () => expect((await call('inspect', { token: rawToken() })).statusCode).toBe(200))
  })

  it('fails globally when SMTP is absent, and global queue capacity treats known/unknown equally', async () => {
    const p = await makePerson()
    const disabled = buildApp(config, { db: db(), emailTransport: null })
    try {
      await disabled.ready()
      for (const email of [p.email, 'unknown@example.test']) {
        const result = await disabled.inject({ method: 'POST', url: '/api/auth/password-recovery/request', payload: { email } })
        expect(result.statusCode).toBe(503)
      }
    } finally { await disabled.close() }
    const queue = new PasswordRecoveryQueue(1)
    const occupied = queue.reserve()!
    const bounded = createService({ send }, queue)
    for (const email of [p.email, 'unknown@example.test']) await expect(bounded.request(email, null)).rejects.toMatchObject({ status: 503 })
    expect(await db().select().from(requests)).toHaveLength(0)
    occupied.release()
  })

  it('persists cooldown/hour limits for unknown addresses and reserves IP budget across different addresses', async () => {
    const unknown = 'never-existed@example.test'
    await service.request(unknown, null)
    await service.queue.drain()
    await expect(service.request(unknown, null)).rejects.toMatchObject({ status: 429 })
    for (let n = 1; n < PASSWORD_RECOVERY_EMAIL_LIMIT; n++) {
      await db().update(requests).set({ createdAt: new Date(Date.now() - 61_000) }).where(eq(requests.emailHash, hashToken(unknown)))
      await service.request(unknown, null)
      await service.queue.drain()
    }
    await db().update(requests).set({ createdAt: new Date(Date.now() - 61_000) })
    await expect(service.request(unknown, null)).rejects.toMatchObject({ status: 429 })
    for (let n = 0; n < PASSWORD_RECOVERY_IP_LIMIT; n++) {
      await service.request(`unknown${n}@example.test`, '192.0.2.1')
      await service.queue.drain()
    }
    await expect(service.request('another@example.test', '192.0.2.1')).rejects.toMatchObject({ status: 429 })
    expect(send).not.toHaveBeenCalled()
  })

  it('serializes concurrent public reservations before any account lookup', async () => {
    const results = await Promise.allSettled([service.request('race@example.test', null), service.request('race@example.test', null)])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await db().select().from(requests)).toHaveLength(1)
    await service.queue.drain()
  })

  it('starts the30-minute proof clock at worker issue, after waiting in the queue', async () => {
    const p = await makePerson()
    const stalled = gate()
    service.queue.reserve()!.start(async () => { await stalled.promise })
    await service.request(p.email, null)
    const acceptedAt = (await proof(p)).createdAt
    const issuedAt = new Date(Date.now() + 16 * 60_000)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(issuedAt)
    stalled.release()
    await service.queue.drain()
    const row = await proof(p)
    expect(row.issuedAt!.getTime()).toBe(issuedAt.getTime())
    expect(row.issuedAt!.getTime()).toBeGreaterThan(acceptedAt.getTime())
    expect(row.expiresAt!.getTime() - row.issuedAt!.getTime()).toBe(PASSWORD_RECOVERY_TTL_MS)
    expect(row.tokenHash).toBe(hashToken(rawToken()))
  })

  it('invalidates uncertain SMTP delivery; retry waits for the same persistent cooldown', async () => {
    const p = await makePerson()
    send.mockImplementation(async message => { sent.push(message); throw Error(`secret ${message.to} ${message.text}`) })
    await service.request(p.email, null)
    await service.queue.drain()
    expect((await proof(p)).invalidatedAt).not.toBeNull()
    expect((await proof(p)).sentAt).toBeNull()
    await expect(service.inspect(rawToken())).rejects.toMatchObject({ status: 410 })
    await expect(service.request(p.email, null)).rejects.toMatchObject({ status: 429 })
    expect(logs.join('')).not.toContain(p.email)
    expect(logs.join('')).not.toContain(rawToken())
  })

  it('keeps the previous proof until a newer request is actually processed, then allows only the new proof', async () => {
    const p = await makePerson()
    const first = await issue(p)
    await age(p)
    const stalled = gate()
    service.queue.reserve()!.start(async () => { await stalled.promise })
    await service.request(p.email, null)
    expect(await service.inspect(first)).toMatchObject({ login: p.user.login })
    stalled.release()
    await service.queue.drain()
    await expect(service.inspect(first)).rejects.toMatchObject({ status: 410 })
    expect(await service.inspect(rawToken())).toMatchObject({ login: p.user.login })
  })

  it('rejects query/path tokens, both factors and password-only confirmation without consuming a proof', async () => {
    const p = await makePerson()
    const token = await issue(p)
    for (const route of [`/api/auth/password-recovery/inspect?token=${token}`, `/api/auth/password-recovery/inspect/${token}`]) {
      const result = await app.inject({ method: 'POST', url: route, payload: {} })
      expect([400, 404]).toContain(result.statusCode)
    }
    for (const payload of [{ token, password }, { token, password, code: '123456', ...factor(p) }]) {
      expect((await call('confirm', payload)).statusCode).toBe(400)
    }
    expect((await proof(p)).usedAt).toBeNull()
    expect((await proof(p)).failures).toBe(0)
  })

  it('rejects weak passwords before spending a factor or counting a factor failure', async () => {
    const p = await makePerson()
    const token = await issue(p)
    const recoveryCode = p.codes[0]!
    const result = await call('confirm', { token, password: 'short', recoveryCode })
    expect(result.statusCode).toBe(400)
    expect(result.json().error).toBe('weak_password')
    expect((await proof(p)).failures).toBe(0)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
  })

  it('commits each wrong factor, burns the fifth, and never changes the password or sessions', async () => {
    const p = await makePerson()
    const token = await issue(p)
    for (let n = 1; n <= PASSWORD_RECOVERY_MAX_FAILURES; n++) {
      await expect(service.confirm({ token, password, code: wrongCode(p.secret) }, meta, false)).rejects.toMatchObject({ status: n === 5 ? 410 : 400 })
      expect((await proof(p)).failures).toBe(n)
    }
    expect(await db().select().from(loginAttempts).where(eq(loginAttempts.login, p.user.login))).toHaveLength(5)
    expect((await db().select().from(users).where(eq(users.id, p.user.id)))[0]!.passwordHash).toBe(p.user.passwordHash)
    expect(await db().select().from(sessions).where(eq(sessions.id, p.credentials.sessionId))).toHaveLength(1)
    await expect(service.confirm({ token, password, ...factor(p) }, meta, false)).rejects.toMatchObject({ status: 410 })
  })

  it.each(['code', 'recoveryCode'] as const)('changes only password/web credentials with %s, preserving2FA/Telegram/MCP/contact', async which => {
    const p = await makePerson()
    await db().insert(telegramLinks).values({ userId: p.user.id, chatId: 900000 + sequence })
    await db().insert(mcpKeys).values({ userId: p.user.id, label: 'existing', keyHash: hashToken(`mcp${sequence}`) })
    await db().insert(pushSubscriptions).values({ userId: p.user.id, endpoint: `https://push.example.test/${sequence}`, p256dh: 'key', auth: 'secret' })
    const token = await issue(p)
    const originalContact = (await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.user.id)))[0]
    const second = which === 'code' ? { code: totpCode(p.secret, Date.now()) } : factor(p)
    const close = vi.spyOn(liveHub, 'closeSessions')
    const result = await call('confirm', { token, password, ...second })
    expect(result.statusCode, result.body).toBe(200)
    const access = result.cookies.find(cookie => cookie.name === SESSION_COOKIE)!.value
    const refresh = result.cookies.find(cookie => cookie.name === REFRESH_COOKIE)!.value
    expect(result.json().me.id).toBe(p.user.id)
    expect(result.headers['cache-control']).toBe('no-store')
    expect(close).toHaveBeenCalledExactlyOnceWith([p.credentials.sessionId])
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: access } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: p.credentials.accessToken } })).statusCode).toBe(401)
    expect((await refreshWebSession(db(), webKey, { refreshToken: p.credentials.refreshToken })).kind).toBe('unauthorized')
    expect((await refreshWebSession(db(), webKey, { refreshToken: refresh })).kind).toBe('refreshed')
    const changed = (await db().select().from(users).where(eq(users.id, p.user.id)))[0]!
    expect(await verifyPassword(changed.passwordHash!, password)).toBe(true)
    expect(changed.totpSecretEnc).toBe(p.user.totpSecretEnc)
    expect(changed.totpEnabled).toBe(true)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(which === 'code' ? 16 : 15)
    expect(await db().select().from(telegramLinks).where(eq(telegramLinks.userId, p.user.id))).toHaveLength(1)
    expect((await db().select().from(mcpKeys).where(eq(mcpKeys.userId, p.user.id)))[0]!.revokedAt).toBeNull()
    expect(await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, p.user.id))).toHaveLength(0)
    expect((await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.user.id)))[0]).toEqual(originalContact)
    expect(await db().select().from(webSessionTokens).where(eq(webSessionTokens.sessionId, p.credentials.sessionId))).toHaveLength(0)
    const [entry] = await db().select().from(adminJournal).where(and(eq(adminJournal.action, 'password_changed_by_link'), eq(adminJournal.actorId, p.user.id))).orderBy(desc(adminJournal.id))
    expect(entry!.basis).toBe('по подтверждённой почте')
    expect(JSON.stringify(entry)).not.toContain(token)
    expect(logs.join('')).not.toContain(token)
    expect(logs.join('')).not.toContain(password)
    await expect(service.confirm({ token, password, ...factor(p) }, meta, false)).rejects.toMatchObject({ status: 410 })
  })

  it('serializes concurrent confirmation: one success, one spent proof and one spent recovery code', async () => {
    const p = await makePerson()
    const token = await issue(p)
    const input = { token, password, ...factor(p) }
    const results = await Promise.allSettled([service.confirm(input, meta, false), service.confirm(input, meta, false)])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(15)
    expect(await db().select().from(sessions).where(eq(sessions.userId, p.user.id))).toHaveLength(1)
  })

  it.each(['code', 'recoveryCode'] as const)('rejects replay of a previously consumed %s on a new proof', async which => {
    const p = await makePerson()
    const token = await issue(p)
    const second = which === 'code' ? { code: totpCode(p.secret, Date.now()) } : factor(p)
    await service.confirm({ token, password, ...second }, meta, false)
    await age(p)
    const next = await issue(p)
    await expect(service.confirm({ token: next, password, ...second }, meta, false)).rejects.toMatchObject({ status: 400, body: { error: 'invalid_code' } })
    expect((await proof(p)).failures).toBe(1)
    await expect(service.confirm({ token: next, password, ...factor(p) }, meta, false)).resolves.toHaveProperty('sessionToken')
  })

  it('rolls successful factor consumption back if the password transaction later fails', async () => {
    const p = await makePerson()
    const token = await issue(p)
    const recoveryCode = p.codes[0]!
    // A temporary trigger confined to this private DB proves rollback after the factor has succeeded.
    await db().execute(sql`CREATE FUNCTION recovery_test_fail_journal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test rollback'; END $$`)
    await db().execute(sql`CREATE TRIGGER recovery_test_fail BEFORE INSERT ON admin_journal FOR EACH ROW EXECUTE FUNCTION recovery_test_fail_journal()`)
    try { await expect(service.confirm({ token, password, recoveryCode }, meta, false)).rejects.toThrow() }
    finally {
      await db().execute(sql`DROP TRIGGER recovery_test_fail ON admin_journal`)
      await db().execute(sql`DROP FUNCTION recovery_test_fail_journal()`)
    }
    expect((await proof(p)).usedAt).toBeNull()
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
    expect(await db().select().from(sessions).where(eq(sessions.id, p.credentials.sessionId))).toHaveLength(1)
    await expect(service.confirm({ token, password, recoveryCode }, meta, false)).resolves.toHaveProperty('sessionToken')
  })

  it.each(['password', 'totp', 'email', 'verifiedAt'] as const)('rechecks %s after waiting for account lock', async field => {
    const p = await makePerson()
    const token = await issue(p)
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
      const pending = observed(service.confirm({ token, password, ...factor(p) }, meta, false))
      await waitForLockWaiters(testDb, 1)
      if (field === 'password') await locker.query('UPDATE users SET password_hash=$2 WHERE id=$1', [p.user.id, 'replacement-password-hash'])
      if (field === 'totp') await locker.query('UPDATE users SET totp_secret_enc=$2 WHERE id=$1', [p.user.id, encryptSecret(generateTotpSecret(), key)])
      if (field === 'email') await locker.query('UPDATE recovery_emails SET email=$2 WHERE user_id=$1', [p.user.id, `changed${sequence}@example.test`])
      if (field === 'verifiedAt') await locker.query("UPDATE recovery_emails SET verified_at=verified_at+interval '1 second' WHERE user_id=$1", [p.user.id])
      await locker.query('COMMIT')
      await expect(pending).rejects.toMatchObject({ status: 410 })
    } finally { await locker.query('ROLLBACK'); locker.release() }
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
  })

  it.each(['expiry', 'fresh_factor', 'fresh_session'] as const)('uses fresh clocks after hashing/lock wait: %s', async scenario => {
    const p = await makePerson()
    const token = await issue(p)
    const future = new Date(Date.now() + (scenario === 'expiry' ? 31 : 16) * 60_000)
    const held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const input = scenario === 'fresh_factor' ? { token, password, code: totpCode(p.secret, future.getTime()) } : { token, password, ...factor(p) }
    const pending = observed(service.confirm(input, meta, false))
    try {
      await waitForLockWaiters(testDb, 1)
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(future)
    } finally { await held.release() }
    if (scenario === 'expiry') {
      await expect(pending).rejects.toMatchObject({ status: 410 })
      expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
    } else {
      const result = await pending
      expect(result.sessionToken.accessExpiresAt.getTime() - future.getTime()).toBe(WEB_ACCESS_TTL_MS)
      expect(await hasCurrentWebAccess(db(), { id: p.user.id, sessionId: result.sessionToken.sessionId, webTokenId: result.sessionToken.webTokenId }, future)).toBe(true)
    }
  })

  it.each(['block_cycle', 'reset', 'admin_link', 'remove_email', 'replace_email'] as const)('invalidates active proofs for %s', async action => {
    const p = await makePerson()
    const token = await issue(p)
    const emailService = new RecoveryEmailService(db(), { send }, publicUrl, key)
    if (action === 'block_cycle') await lockPerson(p, async tx => {
      await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.user.id))
      await closeAllEntrances(tx, p.user.id)
      await tx.update(users).set({ disabledAt: null }).where(eq(users.id, p.user.id))
    })
    if (action === 'reset') await resetAccessAndInvite(db(), p.user.id, { createdBy: null, publicUrl })
    if (action === 'admin_link') await lockPerson(p, tx => createPasswordLink(tx, p.user.id, { createdBy: null, publicUrl }))
    const context = { actor: { id: p.user.id, sessionId: p.credentials.sessionId, webTokenId: p.credentials.webTokenId }, ip: null }
    if (action === 'remove_email') await emailService.remove(context, factor(p))
    if (action === 'replace_email') {
      await emailService.request(context, { email: `replacement${sequence}@example.test`, ...factor(p) })
      // Pending email40 does not disable an established recovery41 proof.
      expect(await service.inspect(token)).toMatchObject({ login: p.user.login })
      await emailService.confirm(context, rawToken())
    }
    await expect(service.inspect(token)).rejects.toMatchObject({ status: 410 })
    expect((await proof(p)).invalidatedAt).not.toBeNull()
  })

  it.each(['block_cycle', 'reset', 'admin_link', 'remove_email'] as const)('cancels unstarted public jobs across %s', async action => {
    const p = await makePerson()
    const held = gate()
    service.queue.reserve()!.start(async () => { await held.promise })
    await service.request(p.email, null)
    try {
      if (action === 'block_cycle') await lockPerson(p, async tx => {
        await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.user.id))
        await closeAllEntrances(tx, p.user.id)
        await tx.update(users).set({ disabledAt: null }).where(eq(users.id, p.user.id))
      })
      if (action === 'reset') await resetAccessAndInvite(db(), p.user.id, { createdBy: null, publicUrl })
      if (action === 'admin_link') await lockPerson(p, tx => createPasswordLink(tx, p.user.id, { createdBy: null, publicUrl }))
      if (action === 'remove_email') await new RecoveryEmailService(db(), { send }, publicUrl, key).remove({ actor: {
        id: p.user.id, sessionId: p.credentials.sessionId, webTokenId: p.credentials.webTokenId }, ip: null }, factor(p))
    } finally { held.release() }
    await service.queue.drain()
    expect(sent).toHaveLength(0)
    expect((await proof(p)).invalidatedAt).not.toBeNull()
    expect((await proof(p)).tokenHash).toBeNull()
  })

  it.each(['block_cycle', 'remove_email', 'replace_email', 'password_change', 'expiry'] as const)('rechecks an in-flight SMTP job after %s without holding DB locks during SMTP', async action => {
    const p = await makePerson()
    const started = gate()
    const sentGate = gate()
    send.mockImplementation(async message => {
      sent.push(message)
      if (message.subject === 'Восстановление пароля') { started.release(); await sentGate.promise }
    })
    await service.request(p.email, null)
    await started.promise
    const original = rawToken()
    try {
      if (action === 'block_cycle') await lockPerson(p, async tx => {
        await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.user.id))
        await closeAllEntrances(tx, p.user.id)
        await tx.update(users).set({ disabledAt: null }).where(eq(users.id, p.user.id))
      })
      const emailService = new RecoveryEmailService(db(), { send }, publicUrl, key)
      const context = { actor: { id: p.user.id, sessionId: p.credentials.sessionId, webTokenId: p.credentials.webTokenId }, ip: null }
      if (action === 'remove_email') await emailService.remove(context, factor(p))
      if (action === 'replace_email') {
        await emailService.request(context, { email: `smtp-replacement${sequence}@example.test`, ...factor(p) })
        await emailService.confirm(context, rawToken())
      }
      // Exercise the sender's defensive snapshot recheck even if a credential writer omitted its explicit invalidation hook.
      if (action === 'password_change') await lockPerson(p, tx => tx.update(users).set({ passwordHash: 'replacement-password-hash' }).where(eq(users.id, p.user.id)))
      if (action === 'expiry') {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(Date.now() + 31 * 60_000)
      }
    } finally { sentGate.release() }
    await service.queue.drain()
    expect((await proof(p)).sentAt).toBeNull()
    await expect(service.inspect(original)).rejects.toMatchObject({ status: 410 })
  })

  it('cannot activate an older SMTP job after a newer process issued a replacement', async () => {
    const p = await makePerson()
    const started = gate()
    const sentGate = gate()
    send.mockImplementation(async message => { sent.push(message); started.release(); await sentGate.promise })
    await service.request(p.email, null)
    await started.promise
    const oldToken = rawToken()
    let newToken: string
    try {
      await age(p)
      const second = createService({ send: async message => { sent.push(message) } })
      await second.request(p.email, null)
      await second.queue.drain()
      newToken = rawToken()
      expect(await second.inspect(newToken)).toMatchObject({ login: p.user.login })
    } finally { sentGate.release() }
    await service.queue.drain()
    await expect(service.inspect(oldToken)).rejects.toMatchObject({ status: 410 })
    expect(await service.inspect(newToken!)).toMatchObject({ login: p.user.login })
    const rows = await db().select().from(requests).where(eq(requests.emailHash, hashToken(p.email))).orderBy(requests.id)
    expect(rows[0]!.sentAt).toBeNull()
    expect(rows[0]!.invalidatedAt).not.toBeNull()
  })

  it.each(['issue', 'activation'] as const)('blocks older first %s after another worker accepted a newer reservation but did not issue it', async stage => {
    const p = await makePerson()
    // Cooldown aging below must not move the original reservation before this contact was verified.
    await db().update(recoveryEmails).set({ verifiedAt: new Date(Date.now() - 120_000) }).where(eq(recoveryEmails.userId, p.user.id))
    const firstGate = gate()
    const secondGate = gate()
    const smtpStarted = gate()
    if (stage === 'issue') service.queue.reserve()!.start(async () => { await firstGate.promise })
    else send.mockImplementation(async message => { sent.push(message); smtpStarted.release(); await firstGate.promise })
    const second = createService({ send: async message => { sent.push(message) } })
    second.queue.reserve()!.start(async () => { await secondGate.promise })
    let oldToken: string | undefined
    try {
      await service.request(p.email, null)
      if (stage === 'activation') { await smtpStarted.promise; oldToken = rawToken() }
      await age(p)
      expect(await second.request(p.email, null)).toEqual({ accepted: true })
      expect((await proof(p)).issuedAt).toBeNull()
      // The first worker resumes while the second worker remains gated before issue.
      firstGate.release()
      await service.queue.drain()
      const rows = await db().select().from(requests).where(eq(requests.emailHash, hashToken(p.email))).orderBy(requests.id)
      expect(rows[0]!.sentAt).toBeNull()
      expect(rows[0]!.invalidatedAt).not.toBeNull()
      expect(rows[1]!.issuedAt).toBeNull()
      if (oldToken) await expect(service.inspect(oldToken)).rejects.toMatchObject({ status: 410 })
      // A failed/cancelled newer job is still a superseding reservation: an old inactive link never comes back.
      const closing = second.queue.close()
      secondGate.release()
      await closing
      expect((await proof(p)).tokenHash).toBeNull()
    } finally { firstGate.release(); secondGate.release() }
    await second.queue.drain()
  })

  it('holds the reservation lock through activation commit, while an already-active proof survives a later queued reservation', async () => {
    const p = await makePerson()
    const smtpGate = gate()
    const smtpStarted = gate()
    const secondGate = gate()
    const second = createService({ send: async message => { sent.push(message) } })
    second.queue.reserve()!.start(async () => { await secondGate.promise })
    send.mockImplementation(async message => { sent.push(message); smtpStarted.release(); await smtpGate.promise })
    const activationGate = await holdLock(testDb, 'SELECT pg_advisory_xact_lock($1)', [2026111142])
    let newer: Promise<unknown> | undefined
    try {
      await db().execute(sql`CREATE FUNCTION recovery_test_activation_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(2026111142); RETURN NEW; END $$`)
      await db().execute(sql`CREATE TRIGGER recovery_test_activation BEFORE UPDATE OF sent_at ON password_recovery_requests FOR EACH ROW WHEN (OLD.sent_at IS NULL AND NEW.sent_at IS NOT NULL) EXECUTE FUNCTION recovery_test_activation_gate()`)
      await service.request(p.email, null)
      await smtpStarted.promise
      const token = rawToken()
      await age(p)
      smtpGate.release()
      await waitForLockWaiters(testDb, 1) // First worker reached the activation write, after its newest-reservation check.
      let accepted = false
      newer = observed(second.request(p.email, null).then(value => { accepted = true; return value }))
      await waitForLockWaiters(testDb, 2) // The new public reservation must wait for the first worker's commit.
      expect(accepted).toBe(false)
      await activationGate.release()
      await service.queue.drain()
      await expect(newer).resolves.toEqual({ accepted: true })
      expect((await proof(p)).issuedAt).toBeNull()
      expect(await service.inspect(token)).toMatchObject({ login: p.user.login })
    } finally {
      smtpGate.release()
      await activationGate.release()
      await service.queue.drain()
      await newer
      await db().execute(sql`DROP TRIGGER IF EXISTS recovery_test_activation ON password_recovery_requests`)
      await db().execute(sql`DROP FUNCTION IF EXISTS recovery_test_activation_gate()`)
      secondGate.release()
      await second.queue.drain()
    }
  })

  it('shutdown cancels queued sends and drains/inactivates a started send', async () => {
    const p = await makePerson()
    const other = await makePerson()
    const started = gate()
    const sentGate = gate()
    send.mockImplementation(async message => { sent.push(message); started.release(); await sentGate.promise })
    await service.request(p.email, null)
    await started.promise
    await service.request(other.email, null)
    const closing = service.queue.close()
    sentGate.release()
    await closing
    expect(sent).toHaveLength(1)
    expect((await proof(p)).invalidatedAt).not.toBeNull()
    expect((await proof(other)).tokenHash).toBeNull()
    await expect(service.inspect(rawToken())).rejects.toMatchObject({ status: 410 })
  })

  it('preserves the72-hour admin-link contract and makes admin password change invalidate email recovery', async () => {
    const p = await makePerson()
    const issuedAt = new Date()
    const link = await db().transaction(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, p.user.id)).for('update')
      return createPasswordLink(tx, p.user.id, { createdBy: null, publicUrl, now: issuedAt })
    })
    expect(new Date(link.expiresAt).getTime() - issuedAt.getTime()).toBe(72 * 60 * 60_000)
    const token = await issue(p)
    const [adminProof] = await db().select().from(invites).where(eq(invites.tokenHash, hashToken(new URL(link.inviteUrl).pathname.split('/').at(-1)!)))
    const result = await changePasswordByLink(db(), {
      linkId: adminProof!.id, userId: p.user.id, secretEnc: p.user.totpSecretEnc!, secret: decryptSecret(p.user.totpSecretEnc!, key),
      passwordHash: 'legacy-hash-contract', webKey, ...factor(p), meta, now: new Date(), offerWelcome: false,
    })
    expect(result.kind).toBe('changed')
    await expect(service.inspect(token)).rejects.toMatchObject({ status: 410 })
  })

  it('keeps ordinary contact-email edits independent and applies existing login throttles', async () => {
    const p = await makePerson()
    const token = await issue(p)
    await db().update(users).set({ email: 'ordinary-contact@example.test' }).where(eq(users.id, p.user.id))
    expect(await service.inspect(token)).toMatchObject({ login: p.user.login })
    await db().insert(loginAttempts).values(Array.from({ length: 10 }, () => ({ login: p.user.login, ip: meta.ip, success: false })))
    await expect(service.confirm({ token, password, ...factor(p) }, meta, false)).rejects.toMatchObject({ status: 429 })
    expect((await proof(p)).failures).toBe(0)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
  })

  it.each(['login', 'ip'] as const)('rejects an existing %s throttle before calling Argon2', async subject => {
    const p = await makePerson()
    const token = await issue(p)
    const hashNewPassword = vi.fn(async (_plain: string) => 'this-hasher-must-not-run')
    const guarded = createService({ send }, new PasswordRecoveryQueue(), hashNewPassword)
    await db().insert(loginAttempts).values(Array.from({ length: subject === 'login' ? 10 : 30 }, () => ({
      login: subject === 'login' ? p.user.login : 'another-login', ip: subject === 'ip' ? meta.ip : '192.0.2.33', success: false,
    })))
    await expect(guarded.confirm({ token, password, ...factor(p) }, meta, false)).rejects.toMatchObject({ status: 429 })
    expect(hashNewPassword).not.toHaveBeenCalled()
    expect((await proof(p)).failures).toBe(0)
    expect((await proof(p)).usedAt).toBeNull()
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
  })

  it('rechecks throttle after a successful preflight and hashing while waiting for the user lock', async () => {
    const p = await makePerson()
    const token = await issue(p)
    const hashNewPassword = vi.fn(async (_plain: string) => 'hashed-before-the-lock')
    const guarded = createService({ send }, new PasswordRecoveryQueue(), hashNewPassword)
    const held = await holdLock(testDb, 'SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.user.id])
    const pending = observed(guarded.confirm({ token, password, ...factor(p) }, meta, false))
    try {
      await waitForLockWaiters(testDb, 1)
      expect(hashNewPassword).toHaveBeenCalledExactlyOnceWith(password)
      await db().insert(loginAttempts).values(Array.from({ length: 10 }, () => ({ login: p.user.login, ip: meta.ip, success: false })))
    } finally { await held.release() }
    await expect(pending).rejects.toMatchObject({ status: 429 })
    expect((await proof(p)).failures).toBe(0)
    expect((await proof(p)).usedAt).toBeNull()
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.user.id))).toHaveLength(16)
  })

  it('reads the reservation clock after its advisory-lock wait', async () => {
    const held = await holdLock(testDb, 'SELECT pg_advisory_xact_lock($1)', [PASSWORD_RECOVERY_RESERVATION_LOCK])
    const pending = observed(service.request('clock@example.test', null))
    const future = new Date(Date.now() + 16 * 60_000)
    try {
      await waitForLockWaiters(testDb, 1)
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(future)
    } finally { await held.release() }
    await pending
    await service.queue.drain()
    expect((await db().select().from(requests))[0]!.createdAt.getTime()).toBe(future.getTime())
  })
})
