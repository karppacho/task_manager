import { randomBytes } from 'node:crypto'
import { RequestRecoveryEmailInput } from '@task-manager/shared/model'
import { and, count, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { encryptSecret, generateRecoveryCodes, generateToken, generateTotpSecret, hashToken, totpCode } from '../../auth'
import { webTokenKey } from '../../auth/web-tokens'
import { loadConfig } from '../../config'
import { emailVerifications, loginAttempts, recoveryCodes, recoveryEmails, sessions, users } from '../../db/schema'
import { SESSION_COOKIE } from '../../http/session'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { observed, stillWaiting, waitForLockWaiters } from '../../test/races'
import { closeAllEntrances, createSession, resetAccessAndInvite, resetOwner } from '../auth/service'
import { EMAIL_CONFIRM_MAX_FAILURES, EMAIL_IP_SEND_LIMIT, EMAIL_TARGET_SEND_LIMIT, EMAIL_USER_SEND_LIMIT, EMAIL_VERIFICATION_TTL_MS, RecoveryEmailService } from './service'
import type { EmailTransport } from './transport'

const key = randomBytes(32)
const publicUrl = 'https://tasks.example.test'
type Person = { id: string; secret: string; session: string; actor: { id: string; sessionId: string; webTokenId: string }; codes: string[] }
type Message = Parameters<EmailTransport['send']>[0]

describe.skipIf(!TEST_DATABASE_URL)('private recovery email on real Postgres5433', () => {
  let testDb: TestDb
  let app: FastifyInstance
  let service: RecoveryEmailService
  const sent: Message[] = []
  const logs: string[] = []
  const send = vi.fn(async (message: Message) => { sent.push(message) })
  let sequence = 0
  const db = () => testDb.db
  const config = loadConfig({ NODE_ENV: 'test', PUBLIC_URL: publicUrl, TOTP_ENCRYPTION_KEY: key.toString('base64') })

  beforeAll(async () => {
    testDb = await createTestDb()
    service = new RecoveryEmailService(db(), { send }, publicUrl, key)
    app = buildApp(config, { db: db(), emailTransport: { send }, logStream: { write: (line) => { logs.push(line) } } })
    await app.ready()
  }, 60_000)
  afterAll(async () => { await app?.close(); await testDb?.drop() })
  beforeEach(async () => {
    await db().delete(emailVerifications)
    await db().delete(recoveryEmails)
    await db().delete(loginAttempts)
    sent.length = 0
    logs.length = 0
    send.mockReset().mockImplementation(async (message: Message) => { sent.push(message) })
  })

  async function person(role: 'owner' | 'member' = 'member'): Promise<Person> {
    const secret = generateTotpSecret()
    const [user] = await db().insert(users).values({
      login: `email${++sequence}`, firstName: 'Email', lastName: 'Test', role, isAdmin: role === 'owner',
      passwordHash: 'existing-password-hash', totpSecretEnc: encryptSecret(secret, key), totpEnabled: true,
    }).returning({ id: users.id })
    const credentials = await db().transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user!.id)).for('update')
      return createSession(tx, user!.id, { userAgent: null, ip: null }, webTokenKey(key))
    })
    const recovery = generateRecoveryCodes(16)
    await db().insert(recoveryCodes).values(recovery.hashes.map((codeHash) => ({ userId: user!.id, codeHash })))
    return { id: user!.id, secret, session: credentials.accessToken,
      actor: { id: user!.id, sessionId: credentials.sessionId, webTokenId: credentials.webTokenId }, codes: recovery.codes }
  }
  const context = (p: Person) => ({ actor: p.actor, ip: null })
  const factor = (p: Person) => ({ recoveryCode: p.codes.shift()! })
  const token = (index = sent.length - 1) => new URLSearchParams(new URL(sent[index]!.text.match(/https:\/\/\S+/)![0]).hash.slice(1)).get('token')!
  const request = (p: Person, email = `${p.id}@example.test`) => service.request(context(p), RequestRecoveryEmailInput.parse({ email, ...factor(p) }))
  async function age(p: Person) {
    await db().update(emailVerifications).set({ createdAt: new Date(Date.now() - 61_000) }).where(eq(emailVerifications.userId, p.id))
  }
  const call = (p: Person | null, route: string, payload?: object) => app.inject({
    method: payload ? 'POST' : 'GET', url: `/api/auth/recovery-email${route}`,
    ...(p ? { headers: { cookie: `${SESSION_COOKIE}=${p.session}` } } : {}), ...(payload ? { payload } : {}),
  })

  it('uses actual existing TOTP, rejects its replay and does not require a second TOTP at confirmation', async () => {
    const p = await person()
    const code = totpCode(p.secret, Date.now())
    await service.request(context(p), { email: 'first@example.test', code })
    const link = token()
    await age(p)
    await expect(service.request(context(p), { email: 'second@example.test', code })).rejects.toMatchObject({ status: 400, body: { error: 'invalid_code' } })
    await service.confirm(context(p), link)
    expect((await service.status(context(p))).verifiedEmail).toBe('first@example.test')
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.id))).toHaveLength(16)
  })

  it('normalizes the target, stores only a token hash, and keeps it private from ordinary contact DTOs', async () => {
    const p = await person()
    const result = await request(p, 'Mixed@Example.Test')
    expect(result).toMatchObject({ accepted: true })
    const [row] = await db().select().from(emailVerifications).where(eq(emailVerifications.userId, p.id))
    expect(row!.email).toBe('mixed@example.test')
    expect(row!.tokenHash).toBe(hashToken(token()))
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(EMAIL_VERIFICATION_TTL_MS)
    expect(sent[0]!.text).toContain('/confirm-email#token=')
    expect(JSON.stringify(row)).not.toContain(token())
    const status = await call(p, '')
    expect(status.json()).toMatchObject({ configured: true, pendingEmail: 'mixed@example.test', verifiedEmail: null })
    expect(status.headers['cache-control']).toBe('no-store')
    expect(status.body).not.toContain(token())
    for (const url of ['/api/auth/me', '/api/directory', `/api/users/${p.id}`]) {
      const response = await app.inject({ method: 'GET', url, headers: { cookie: `${SESSION_COOKIE}=${p.session}` } })
      expect(response.statusCode).toBe(200)
      expect(response.body).not.toContain('mixed@example.test')
      expect(response.body).not.toContain(row!.tokenHash)
    }
  })

  it('never verifies ordinary profile email changes and leaves verified recovery contact independent', async () => {
    const p = await person()
    await db().update(users).set({ email: 'ordinary@example.test' }).where(eq(users.id, p.id))
    expect((await service.status(context(p))).verifiedEmail).toBeNull()
    await request(p, 'recovery@example.test')
    await service.confirm(context(p), token())
    const patched = await app.inject({ method: 'PATCH', url: '/api/users/me', headers: { cookie: `${SESSION_COOKIE}=${p.session}` }, payload: { email: 'new-contact@example.test' } })
    expect(patched.statusCode).toBe(200)
    expect((await service.status(context(p))).verifiedEmail).toBe('recovery@example.test')
    expect((await db().select().from(users).where(eq(users.id, p.id)))[0]!.email).toBe('new-contact@example.test')
  })

  it('keeps the previous verified contact until the new address is confirmed, then atomically replaces it', async () => {
    const p = await person()
    await request(p, 'old@example.test'); await service.confirm(context(p), token())
    await age(p); await request(p, 'new@example.test')
    expect((await service.status(context(p))).verifiedEmail).toBe('old@example.test')
    await service.confirm(context(p), token())
    expect((await service.status(context(p))).verifiedEmail).toBe('new@example.test')
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.id))).toHaveLength(1)
  })

  it('invalidates the old link on resend; link ownership cannot cross accounts or choose a different email', async () => {
    const p = await person(), other = await person()
    await request(p, 'old@example.test'); const old = token()
    await age(p); await request(p, 'target@example.test'); const fresh = token()
    await expect(service.confirm(context(p), old)).rejects.toMatchObject({ status: 410 })
    await expect(service.confirm(context(other), fresh)).rejects.toMatchObject({ status: 410 })
    expect((await call(p, '/confirm', { token: fresh, email: 'changed@example.test' })).statusCode).toBe(400)
    await service.confirm(context(p), fresh)
    expect((await service.status(context(p))).verifiedEmail).toBe('target@example.test')
  })

  it('expires after30 minutes, is single-use, and exactly one concurrent confirmation succeeds', async () => {
    const p = await person()
    await request(p)
    const expired = token()
    await db().update(emailVerifications).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(emailVerifications.userId, p.id))
    await expect(service.confirm(context(p), expired)).rejects.toMatchObject({ status: 410 })
    await age(p); await request(p)
    const link = token()
    const results = await Promise.allSettled([service.confirm(context(p), link), service.confirm(context(p), link)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 410 } })
    await expect(service.confirm(context(p), link)).rejects.toMatchObject({ status: 410 })
  })

  it('allows only one account to claim the same normalized address during concurrent confirmations', async () => {
    const a = await person(), b = await person()
    await request(a, 'Same@Example.Test'); const ta = token()
    await request(b, 'same@example.test'); const tb = token()
    const results = await Promise.allSettled([service.confirm(context(a), ta), service.confirm(context(b), tb)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } })
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.email, 'same@example.test'))).toHaveLength(1)
  })

  it('preserves the previous verified address when a replacement is already claimed by another account', async () => {
    const a = await person(), b = await person()
    await request(a, 'a@example.test'); await service.confirm(context(a), token())
    await request(b, 'b@example.test'); await service.confirm(context(b), token())
    await age(b); await request(b, 'a@example.test')
    await expect(service.confirm(context(b), token())).rejects.toMatchObject({ status: 409 })
    expect((await service.status(context(b))).verifiedEmail).toBe('b@example.test')
  })

  it('burns a pending link after5 wrong secrets and persists failures without consuming someone else’s link', async () => {
    const p = await person()
    await request(p); const link = token()
    for (let i = 0; i < EMAIL_CONFIRM_MAX_FAILURES; i++) await expect(service.confirm(context(p), generateToken())).rejects.toMatchObject({ status: 410 })
    await expect(service.confirm(context(p), link)).rejects.toMatchObject({ status: 410 })
    const [row] = await db().select().from(emailVerifications).where(eq(emailVerifications.userId, p.id))
    expect(row!.failures).toBe(5)
    expect(row!.invalidatedAt).not.toBeNull()
    expect((await db().select({ n: count() }).from(loginAttempts))[0]!.n).toBe(5)
  })

  it('requires a session and 2FA for changes, including admins, and records bad factors for the login throttle', async () => {
    const p = await person()
    await db().update(users).set({ isAdmin: true }).where(eq(users.id, p.id))
    expect((await call(null, '/request', { email: 'x@example.test', ...factor(p) })).statusCode).toBe(401)
    expect((await call(p, '/request', { email: 'x@example.test' })).statusCode).toBe(400)
    expect((await call(p, '/request', { email: 'x@example.test', recoveryCode: 'wrong-factor' })).statusCode).toBe(400)
    expect((await db().select({ n: count() }).from(loginAttempts))[0]!.n).toBe(1)
    await db().update(users).set({ totpEnabled: false }).where(eq(users.id, p.id))
    await expect(request(p)).rejects.toMatchObject({ status: 403 })
    expect(send).not.toHaveBeenCalled()
  })

  it('rechecks disabled accounts, revoked/expired sessions and changed credentials before confirmation', async () => {
    const p = await person()
    await request(p); const link = token()
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.id))
    await expect(service.confirm(context(p), link)).rejects.toMatchObject({ status: 401 })
    await db().update(users).set({ disabledAt: null, passwordHash: 'replacement-hash' }).where(eq(users.id, p.id))
    await expect(service.confirm(context(p), link)).rejects.toMatchObject({ status: 410 })
    await db().delete(sessions).where(eq(sessions.id, p.actor.sessionId))
    await expect(service.status(context(p))).rejects.toMatchObject({ status: 401 })
    const q = await person()
    await db().update(sessions).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(sessions.id, q.actor.sessionId))
    await expect(request(q)).rejects.toMatchObject({ status: 401 })
  })

  it('rechecks session expiry after waiting for the user lock rather than trusting the onRequest actor', async () => {
    const p = await person()
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.id])
      const waiting = observed(request(p))
      expect(await stillWaiting(waiting, 50)).toBe(true)
      await locker.query('UPDATE sessions SET expires_at=now()-interval \'1 second\' WHERE id=$1', [p.actor.sessionId])
      await locker.query('COMMIT')
      await expect(waiting).rejects.toMatchObject({ status: 401 })
      expect(send).not.toHaveBeenCalled()
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it('rechecks link expiry after the user lock and keeps role changes from bypassing second factor', async () => {
    const p = await person()
    await request(p); const link = token()
    const locker = await testDb.pool.connect()
    await locker.query('BEGIN')
    try {
      await locker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [p.id])
      const waiting = observed(service.confirm(context(p), link))
      expect(await stillWaiting(waiting, 50)).toBe(true)
      await locker.query('UPDATE email_verifications SET expires_at=now()-interval \'1 second\' WHERE user_id=$1', [p.id])
      await locker.query('UPDATE users SET is_admin=true WHERE id=$1', [p.id])
      await locker.query('COMMIT')
      await expect(waiting).rejects.toMatchObject({ status: 410 })
      await age(p)
      await expect(service.request(context(p), { email: 'x@example.test', recoveryCode: 'wrong-factor' })).rejects.toMatchObject({ status: 400 })
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it('does not hold DB locks while sending, and revocation during send cannot activate the link', async () => {
    const p = await person()
    send.mockImplementationOnce(async (message) => {
      sent.push(message)
      await db().transaction(async (tx) => {
        await tx.execute(sqlLockTimeout())
        await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.id))
        await closeAllEntrances(tx, p.id)
      })
    })
    await expect(request(p)).rejects.toMatchObject({ status: 401 })
    const [row] = await db().select().from(emailVerifications).where(eq(emailVerifications.userId, p.id))
    expect(row!.sentAt).toBeNull()
    expect(row!.invalidatedAt).not.toBeNull()
  })

  it('rechecks live authorization after the cross-account email lock, and link expiry after that wait', async () => {
    const p = await person()
    const locker = await testDb.pool.connect()
    const { rows: [{ pid: gatePid }] } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    const waitForEmailGate = async () => {
      await waitForLockWaiters(testDb, 1)
      // Prove the operation reached this precise gate, rather than merely waiting for a pool connection or another lock.
      const { rows } = await testDb.pool.query<{ n: number }>(`
        SELECT count(*)::int AS n FROM pg_locks waiter
        JOIN pg_stat_activity activity ON activity.pid=waiter.pid
        JOIN pg_locks holder ON holder.locktype=waiter.locktype AND holder.classid=waiter.classid
          AND holder.objid=waiter.objid AND holder.objsubid=waiter.objsubid
        WHERE waiter.locktype='advisory' AND waiter.classid=0 AND waiter.objid=2026111040
          AND NOT waiter.granted AND holder.granted AND holder.pid=$1
          AND activity.datname=current_database() AND activity.wait_event_type='Lock' AND activity.wait_event='advisory'
      `, [gatePid])
      expect(rows[0]!.n).toBe(1)
    }
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT pg_advisory_xact_lock(2026111040)')
      const waiting = observed(request(p))
      await waitForEmailGate()
      await locker.query('UPDATE sessions SET expires_at=now()-interval \'1 second\' WHERE id=$1', [p.actor.sessionId])
      await locker.query('COMMIT')
      await expect(waiting).rejects.toMatchObject({ status: 401 })
      expect(send).not.toHaveBeenCalled()

      const q = await person()
      await request(q); const link = token()
      await locker.query('BEGIN')
      await locker.query('SELECT pg_advisory_xact_lock(2026111040)')
      const confirmation = observed(service.confirm(context(q), link))
      await waitForEmailGate()
      await locker.query('UPDATE email_verifications SET expires_at=now()-interval \'1 second\' WHERE user_id=$1', [q.id])
      await locker.query('COMMIT')
      await expect(confirmation).rejects.toMatchObject({ status: 410 })
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it('preserves verified contacts across block/unblock and password-only change, but resets clear both contacts and pending proofs', async () => {
    const p = await person()
    await request(p, 'verified@example.test'); await service.confirm(context(p), token())
    await age(p); await request(p, 'pending@example.test')
    await db().transaction(async (tx) => { await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.id)); await closeAllEntrances(tx, p.id) })
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.id))).toHaveLength(1)
    expect(await db().select().from(emailVerifications).where(and(eq(emailVerifications.userId, p.id), isNull(emailVerifications.invalidatedAt), isNull(emailVerifications.usedAt)))).toHaveLength(0)
    await db().update(users).set({ disabledAt: null, passwordHash: 'changed-only-password' }).where(eq(users.id, p.id))
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.id))).toHaveLength(1)
    await resetAccessAndInvite(db(), p.id, { createdBy: null, publicUrl })
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, p.id))).toHaveLength(0)
    expect(await db().select().from(emailVerifications).where(eq(emailVerifications.userId, p.id))).toHaveLength(0)
  })

  it('also clears recovery ownership through the console resetOwner callgraph', async () => {
    const owner = await person('owner')
    await request(owner, 'owner@example.test'); await service.confirm(context(owner), token())
    await resetOwner(db(), publicUrl)
    expect(await db().select().from(recoveryEmails).where(eq(recoveryEmails.userId, owner.id))).toHaveLength(0)
    expect(await db().select().from(emailVerifications).where(eq(emailVerifications.userId, owner.id))).toHaveLength(0)
  })

  it('requires second factor to remove a verified contact and invalidates any pending address together', async () => {
    const p = await person()
    await request(p, 'verified@example.test'); await service.confirm(context(p), token())
    await age(p); await request(p, 'pending@example.test'); const pending = token()
    await expect(service.remove(context(p), { recoveryCode: 'wrong' })).rejects.toMatchObject({ status: 400 })
    expect((await service.status(context(p))).verifiedEmail).toBe('verified@example.test')
    await service.remove(context(p), factor(p))
    expect((await service.status(context(p)))).toMatchObject({ verifiedEmail: null, pendingEmail: null })
    await expect(service.confirm(context(p), pending)).rejects.toMatchObject({ status: 410 })
  })

  it('returns configured=false and a stable refusal without SMTP, while confirmation/removal remain usable', async () => {
    const p = await person()
    const absent = new RecoveryEmailService(db(), null, publicUrl, key)
    expect((await absent.status(context(p))).configured).toBe(false)
    await expect(absent.request(context(p), { email: 'x@example.test', ...factor(p) })).rejects.toMatchObject({ status: 503, body: { error: 'unavailable', details: { reason: 'email_not_configured' } } })
    expect(send).not.toHaveBeenCalled()
    await request(p); const link = token()
    await absent.confirm(context(p), link)
    await absent.remove(context(p), factor(p))
    expect((await absent.status(context(p))).verifiedEmail).toBeNull()
  })

  it('invalidates failed SMTP sends, reports no accepted delivery, counts the send, and hides error/token/2FA/session from logs', async () => {
    const p = await person()
    const recoveryCode = p.codes.shift()!
    const smtpSecret = 'SMTP-secret-that-must-never-be-logged'
    send.mockImplementationOnce(async (message) => {
      sent.push(message)
      throw new Error(`${smtpSecret} ${message.text}`)
    })
    const response = await call(p, '/request', { email: 'recipient@example.test', recoveryCode })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ error: 'unavailable', details: { reason: 'email_send_failed' } })
    expect(response.body).not.toContain('accepted')
    await expect(service.confirm(context(p), token())).rejects.toMatchObject({ status: 410 })
    await expect(request(p)).rejects.toMatchObject({ status: 429 })
    for (const secret of [token(), recoveryCode, p.session, smtpSecret, 'recipient@example.test']) {
      expect(logs.join('')).not.toContain(secret)
      expect(response.body).not.toContain(secret)
    }
    expect(logs.join('')).toContain('/api/auth/recovery-email/request')
  })

  it('serializes concurrent sends and enforces resend60 seconds without consuming extra recovery codes', async () => {
    const p = await person()
    const results = await Promise.allSettled([request(p), request(p)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 429 } })
    expect(send).toHaveBeenCalledTimes(1)
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.id))).toHaveLength(15)
  })

  it('enforces persistent per-user, per-target and per-IP hourly limits, including across accounts', async () => {
    const p = await person()
    for (let i = 0; i < EMAIL_USER_SEND_LIMIT; i++) { await request(p, `target${i}@example.test`); await age(p) }
    await expect(request(p, 'overflow@example.test')).rejects.toMatchObject({ status: 429 })
    await db().delete(emailVerifications)
    for (let i = 0; i < EMAIL_TARGET_SEND_LIMIT; i++) { const q = await person(); await request(q, 'limited@example.test') }
    await expect(request(await person(), 'limited@example.test')).rejects.toMatchObject({ status: 429 })
    await db().delete(emailVerifications)
    for (let i = 0; i < EMAIL_IP_SEND_LIMIT; i++) {
      const q = await person()
      await service.request({ actor: q.actor, ip: '127.0.0.9' }, { email: `ip${i}@example.test`, ...factor(q) })
    }
    const q = await person()
    await expect(service.request({ actor: q.actor, ip: '127.0.0.9' }, { email: 'ip-overflow@example.test', ...factor(q) })).rejects.toMatchObject({ status: 429 })
  }, 30_000)

  it('applies the existing login/IP throttle to repeated wrong second factors', async () => {
    const p = await person()
    for (let i = 0; i < 10; i++) await expect(service.request(context(p), { email: 'x@example.test', recoveryCode: `wrong${i}` })).rejects.toMatchObject({ status: 400 })
    await expect(request(p)).rejects.toMatchObject({ status: 429 })
    expect(send).not.toHaveBeenCalled()
  })
})

// A regression would hang until lock_timeout if SMTP accidentally moved into the account transaction.
const sqlLockTimeout = () => sql`set local lock_timeout = '500ms'`
