import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { ADMIN_RIGHT_KEYS, type RightsMap } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import { buildApp } from '../../app'
import { encryptSecret, generateTotpSecret, hashPassword, hashToken, totpCode } from '../../auth'
import { webTokenKey } from '../../auth/web-tokens'
import { loadConfig } from '../../config'
import { adminJournal, emailVerifications, invites, mcpKeys, oauthCodes, oauthTokens, pushSubscriptions,
  recoveryCodes, recoveryEmails, sessions, telegramLinkCodes, telegramLinks, users } from '../../db/schema'
import type { RequestActor } from '../../http/session'
import { authenticateAccessToken, consoleClient, issueTokens } from '../../mcp/oauth-store'
import { createCompany, type Company, type Person } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { currentActor } from '../admin/guards'
import { createSession } from '../auth/service'
import { assertLiveWebSession, closeWebSessions } from '../auth/web-sessions'
import { liveHub, SESSION_ENDED_CODE } from '../chats/hub'
import { lockStructure } from '../org/locks'
import { upsertSubscription } from '../push/service'
import { updateUser } from './service'
import { revokeUserWebSessions } from './web-sessions'

const META = { userAgent: null, ip: null }
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/session-reset', keys: { p256dh: 'p', auth: 'a' } }
const allRights = Object.fromEntries(ADMIN_RIGHT_KEYS.map((key) => [key, true])) as RightsMap

describe.skipIf(!TEST_DATABASE_URL)('administrative web-only session revocation', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let wsApp: FastifyInstance
  let company: Company
  let passwordHash: string
  let pause: { url: string; entered: () => void; wait: Promise<void> } | undefined
  const key = randomBytes(32)
  const sockets = new Set<WebSocket>()
  const ids = () => company.ids
  const target = () => ids().e2
  const actor = (who: Person): RequestActor => ({ id: ids()[who], role: who === 'o' ? 'owner' : 'member',
    isAdmin: who === 'o' || who === 'adm', rights: [], sessionId: company.sessionIds[who]! })
  const reset = (who: Person = 'adm', id = target()) => company.call(who, 'POST', `/api/users/${id}/revoke-sessions`)
  const rows = async (userId = target()) => ({
    sessions: await testDb.db.select().from(sessions).where(eq(sessions.userId, userId)),
    push: await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)),
  })
  const journal = () => testDb.db.select().from(adminJournal).where(eq(adminJournal.targetId, target()))

  beforeAll(async () => {
    testDb = await createTestDb()
    passwordHash = await hashPassword('correct horse battery')
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: key.toString('base64') }), { db: testDb.db })
    // Websocket is intentionally encapsulated in chatRoutes; use that instance's in-memory WS injector.
    app.addHook('onRoute', function (options) { if (options.url === '/api/ws') wsApp = this })
    app.addHook('preHandler', async (request) => {
      if (pause && request.url === pause.url && request.headers['x-session-gate'] === 'yes') {
        pause.entered()
        await pause.wait
      }
    })
    await app.ready()
  }, 60_000)
  beforeEach(async () => {
    await testDb.db.execute(sql`TRUNCATE users CASCADE`)
    company = await createCompany(testDb, app)
  })
  afterEach(async () => {
    // injectWS uses in-memory streams: terminate both ends so server close handlers remove the hub entries too.
    for (const socket of wsApp.websocketServer.clients) socket.terminate()
    for (const socket of sockets) socket.terminate()
    sockets.clear()
    await vi.waitFor(() => expect(liveHub.size).toBe(0))
    vi.restoreAllMocks()
    pause = undefined
  })
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  async function signIn(userId = target()) {
    const credentials = await testDb.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
      return createSession(tx, userId, META, webTokenKey(key))
    })
    return { token: credentials.accessToken, id: credentials.sessionId }
  }
  async function connect(token: string) {
    const before = liveHub.size
    const socket = await wsApp.injectWS('/api/ws', { headers: { cookie: `tm_session=${token}` } })
    sockets.add(socket)
    await vi.waitFor(() => expect(liveHub.size).toBe(before + 1))
    return socket
  }

  it.each([['adm', 'o'], ['adm', 'e3'], ['o', 'adm'], ['adm', 'e2']] as const)('allows real %s to revoke another %s', async (who, victim) => {
    if (victim === 'e3') await testDb.db.update(users).set({ isAdmin: true }).where(eq(users.id, ids().e3))
    const response = await reset(who, ids()[victim])
    expect(response.statusCode, response.body).toBe(204)
    expect(await rows(ids()[victim])).toEqual({ sessions: [], push: [] })
    expect((await company.call(victim, 'GET', '/api/auth/me')).statusCode).toBe(401)
    const written = await testDb.db.select().from(adminJournal).where(eq(adminJournal.targetId, ids()[victim]))
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ action: 'user_sessions_revoked', actorId: ids()[who],
      basis: who === 'o' ? 'собственник' : 'администратор', before: null, after: null })
  })

  it('denies delegated rights, self, missing and disabled accounts without revocation or journal', async () => {
    await grantPerson(testDb.db, ids().l2, allRights)
    for (const victim of ['o', 'adm', 'e2'] as const) expect((await reset('l2', ids()[victim])).statusCode).toBe(403)
    expect((await reset('adm', ids().adm)).statusCode).toBe(403)
    expect((await reset('o', ids().o)).statusCode).toBe(403)
    expect((await reset('adm', ids().x)).statusCode).toBe(409)
    expect((await reset('adm', randomUUID())).statusCode).toBe(404)
    expect((await reset('adm', 'invalid')).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `/api/users/${target()}/revoke-sessions` })).statusCode).toBe(401)
    expect((await rows()).sessions).toHaveLength(1)
    expect(await journal()).toHaveLength(0)
  })

  it('revokes two devices, pushes and their live sockets, preserving password, 2FA, email, Telegram and MCP', async () => {
    const second = await signIn()
    await testDb.db.update(users).set({ passwordHash, totpEnabled: true, totpSecretEnc: 'retained-secret',
      totpLastStep: 123, lastLoginAt: new Date() }).where(eq(users.id, target()))
    const client = await consoleClient(testDb.db)
    const tokens = await issueTokens(testDb.db, { clientRowId: client.id, userId: target(), scope: null })
    await testDb.db.insert(mcpKeys).values({ userId: target(), keyHash: 'retained-key', label: 'kept' })
    await testDb.db.insert(oauthCodes).values({ userId: target(), clientId: client.id, codeHash: 'retained-code',
      redirectUri: 'http://localhost/cb', codeChallenge: 'x', expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(telegramLinks).values({ userId: target(), chatId: 7000001 })
    await testDb.db.insert(telegramLinkCodes).values({ userId: target(), codeHash: 'retained-tg', expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(recoveryCodes).values({ userId: target(), codeHash: 'retained-recovery' })
    await testDb.db.insert(recoveryEmails).values({ userId: target(), email: 'kept@example.com', verifiedAt: new Date() })
    await testDb.db.insert(emailVerifications).values({ userId: target(), email: 'pending@example.com', tokenHash: hashToken('retained-email'),
      authFingerprint: 'kept', expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(invites).values({ userId: target(), tokenHash: hashToken('retained-invite'), expiresAt: new Date(Date.now() + 60_000) })
    await upsertSubscription(testDb.db, target(), subscription, actor('e2'))
    const retained = async () => ({
      user: await testDb.db.select().from(users).where(eq(users.id, target())),
      recovery: await testDb.db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, target())),
      email: await testDb.db.select().from(recoveryEmails).where(eq(recoveryEmails.userId, target())),
      pendingEmail: await testDb.db.select().from(emailVerifications).where(eq(emailVerifications.userId, target())),
      telegram: await testDb.db.select().from(telegramLinks).where(eq(telegramLinks.userId, target())),
      telegramCodes: await testDb.db.select().from(telegramLinkCodes).where(eq(telegramLinkCodes.userId, target())),
      mcp: await testDb.db.select().from(mcpKeys).where(eq(mcpKeys.userId, target())),
      oauth: await testDb.db.select().from(oauthTokens).where(eq(oauthTokens.userId, target())),
      oauthCodes: await testDb.db.select().from(oauthCodes).where(eq(oauthCodes.userId, target())),
      invites: await testDb.db.select().from(invites).where(eq(invites.userId, target())),
    })
    const before = await retained()
    const firstSocket = await connect(company.tokens.e2!)
    const secondSocket = await connect(second.token)
    const closed = [once(firstSocket, 'close'), once(secondSocket, 'close')]
    expect((await reset()).statusCode).toBe(204)
    expect((await Promise.all(closed)).map(([code]) => code)).toEqual([SESSION_ENDED_CODE, SESSION_ENDED_CODE])
    expect(await rows()).toEqual({ sessions: [], push: [] })
    expect(await retained()).toEqual(before)
    expect((await company.call('e2', 'GET', '/api/workspace')).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { tm_session: second.token } })).statusCode).toBe(401)
    const mcp = await authenticateAccessToken(testDb.db, tokens.accessToken)
    expect(mcp).not.toBeNull()
    await expect(testDb.db.transaction((tx) => currentActor(tx, mcp!))).resolves.toMatchObject({ id: target() })
  })

  it('rolls back sessions, push and journal together, leaving live sockets open when journal fails', async () => {
    await upsertSubscription(testDb.db, target(), subscription, actor('e2'))
    const socket = await connect(company.tokens.e2!)
    const before = await rows()
    await testDb.db.execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT refuses_session_reset CHECK (action <> 'user_sessions_revoked') NOT VALID`)
    try { expect((await reset()).statusCode).toBe(500) }
    finally { await testDb.db.execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT refuses_session_reset`) }
    expect(await rows()).toEqual(before)
    expect(await journal()).toHaveLength(0)
    expect(socket.readyState).toBe(1)
  })

  it('rejects revoked, expired, mismatched, empty and malformed web actors in shared write guards', async () => {
    const old = actor('e2')
    expect((await reset()).statusCode).toBe(204)
    for (const sessionId of [old.sessionId, company.sessionIds.adm!, '', 'invalid']) {
      await expect(testDb.db.transaction((tx) => currentActor(tx, { ...old, sessionId }))).rejects.toMatchObject({ status: 401 })
    }
    const fresh = await signIn()
    await testDb.db.update(sessions).set({ expiresAt: new Date(0) }).where(eq(sessions.id, fresh.id))
    await expect(testDb.db.transaction((tx) => currentActor(tx, { ...old, sessionId: fresh.id }))).rejects.toMatchObject({ status: 401 })
    const revokedAdmin = actor('adm')
    expect((await reset('o', ids().adm)).statusCode).toBe(204)
    await expect(updateUser(testDb.db, revokedAdmin, target(), { firstName: 'Must not write' })).rejects.toMatchObject({ status: 401 })
    await expect(revokeUserWebSessions(testDb.db, revokedAdmin, target())).rejects.toMatchObject({ status: 401 })
  })

  /** The reset already holds every user and waits at session deletion; later critical operations must wait and recheck. */
  async function duringReset<T>(run: () => Promise<T>): Promise<T> {
    const gate = await holdLock(testDb, 'SELECT id FROM sessions WHERE user_id = $1 FOR UPDATE', [target()])
    const pending: Promise<unknown>[] = []
    try {
      const resetting = observed(reset())
      pending.push(resetting)
      await waitForLockWaiters(testDb, 1)
      const operation = observed(run())
      pending.push(operation)
      await waitForLockWaiters(testDb, 2)
      await gate.release()
      expect((await resetting).statusCode).toBe(204)
      return await operation
    } finally {
      await gate.release()
      await Promise.allSettled(pending)
    }
  }

  it('refuses a push subscribe authorized before reset after waiting for its user lock', async () => {
    const response = await duringReset(() => company.call('e2', 'POST', '/api/push/subscriptions', subscription))
    expect(response.statusCode, response.body).toBe(401)
    expect(await rows()).toEqual({ sessions: [], push: [] })
  })

  it('refuses an old WS handshake that passed middleware while reset was uncommitted', async () => {
    const result = await duringReset(() => wsApp.injectWS('/api/ws', { headers: { cookie: `tm_session=${company.tokens.e2}` } })
      .then(() => 'unexpected open', (error: Error) => error.message))
    expect(result).toBe('Unexpected server response: 401')
    expect(liveHub.size).toBe(0)
  })

  it('refuses an already-authorized critical HTTP write after its browser session was revoked', async () => {
    let release!: () => void
    const ready = new Promise<void>((entered) => {
      pause = { url: `/api/users/${target()}`, entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    })
    const writing = observed(app.inject({ method: 'PATCH', url: `/api/users/${target()}`, cookies: { tm_session: company.tokens.adm! },
      headers: { 'x-session-gate': 'yes' }, payload: { firstName: 'Must not write' } }))
    try {
      await ready
      expect((await reset('o', ids().adm)).statusCode).toBe(204)
    } finally { release() }
    const response = await writing
    expect(response.statusCode, response.body).toBe(401)
    expect((await testDb.db.select().from(users).where(eq(users.id, target())))[0]!.firstName).toBe('E2')
  })

  it('closes an upgraded socket when revocation landed between preValidation and live registration', async () => {
    let release!: () => void
    const ready = new Promise<void>((entered) => {
      pause = { url: '/api/ws', entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    })
    let closed: Promise<unknown[]> | undefined
    const opening = observed(wsApp.injectWS('/api/ws', { headers: { cookie: `tm_session=${company.tokens.e2}`, 'x-session-gate': 'yes' } }, {
      onInit: (socket) => { sockets.add(socket); closed = once(socket, 'close') },
    }))
    try {
      await ready
      expect((await reset()).statusCode).toBe(204)
    } finally { release() }
    await opening
    expect((await closed!)[0]).toBe(SESSION_ENDED_CODE)
    expect(liveHub.size).toBe(0)
  })

  it('allows a newly authenticated login after a concurrent reset without changing password or 2FA', async () => {
    const secret = generateTotpSecret()
    await testDb.db.update(users).set({ login: 'staff.two', passwordHash, totpEnabled: true, totpSecretEnc: encryptSecret(secret, key) }).where(eq(users.id, target()))
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: 'staff.two', password: 'correct horse battery' } })
    expect(login.statusCode, login.body).toBe(200)
    const verified = await duringReset(() => app.inject({ method: 'POST', url: '/api/auth/verify',
      payload: { challenge: login.json().challenge, code: totpCode(secret, Date.now()) } }))
    expect(verified.statusCode, verified.body).toBe(200)
    const token = verified.cookies.find((cookie) => cookie.name === 'tm_session')!.value
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { tm_session: token } })).statusCode).toBe(200)
    expect((await rows()).sessions).toHaveLength(1)
  })

  it('does not register a socket that disconnected while live registration waited for the database', async () => {
    let release!: () => void
    const ready = new Promise<void>((entered) => {
      pause = { url: '/api/ws', entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    })
    const opening = observed(wsApp.injectWS('/api/ws', { headers: {
      cookie: `tm_session=${company.tokens.e2}`, 'x-session-gate': 'yes',
    } }, { onInit: (socket) => { sockets.add(socket) } }))
    await ready
    const gate = await holdLock(testDb, 'SELECT id FROM users WHERE id = $1 FOR UPDATE', [target()])
    // Observe the live-registration transaction completing after the gate releases, rather than relying on a delay.
    const original = testDb.db.transaction.bind(testDb.db)
    let completed!: () => void
    const done = new Promise<void>((resolve) => { completed = resolve })
    vi.spyOn(testDb.db, 'transaction').mockImplementation(async (...args: Parameters<typeof original>) => {
      try { return await original(...args) }
      finally { completed() }
    })
    try {
      release()
      const client = await opening
      await waitForLockWaiters(testDb, 1)
      const server = [...wsApp.websocketServer.clients][0]!
      const closed = once(server, 'close')
      // In-memory injectWS streams need both ends terminated to model a disconnected transport.
      client.terminate()
      server.terminate()
      await closed
      expect(server.readyState).toBe(server.CLOSED)
      await gate.release()
      await done
      expect(liveHub.size).toBe(0)
    } finally {
      release()
      await gate.release()
      await opening.catch(() => {})
    }
  })

  it('waits for a guarded in-flight write to commit before deleting its session', async () => {
    const gate = await holdLock(testDb, 'LOCK TABLE push_subscriptions IN ACCESS EXCLUSIVE MODE')
    const pending: Promise<unknown>[] = []
    try {
      const subscribing = observed(upsertSubscription(testDb.db, target(), subscription, actor('e2')))
      pending.push(subscribing)
      await waitForLockWaiters(testDb, 1)
      const resetting = observed(reset())
      pending.push(resetting)
      await waitForLockWaiters(testDb, 2)
      await gate.release()
      await subscribing
      expect((await resetting).statusCode).toBe(204)
      expect(await rows()).toEqual({ sessions: [], push: [] })
    } finally {
      await gate.release()
      await Promise.allSettled(pending)
    }
  })

  it('serializes an existing currentActor action before reset, and rejects the same stale actor afterwards', async () => {
    const old = actor('e2')
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    const writing = observed(testDb.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      await currentActor(tx, old)
      entered()
      await wait
      await tx.update(users).set({ phone: 'committed-before-reset' }).where(eq(users.id, old.id))
    }))
    let resetting: Promise<LightMyRequestResponse> | undefined
    try {
      await ready
      resetting = observed(reset())
      await waitForLockWaiters(testDb, 1)
    } finally { release() }
    await writing
    expect((await resetting!).statusCode).toBe(204)
    await expect(testDb.db.transaction((tx) => currentActor(tx, old))).rejects.toMatchObject({ status: 401 })
    expect((await testDb.db.select().from(users).where(eq(users.id, old.id)))[0]!.phone).toBe('committed-before-reset')
  })

  it('keeps a new session and its socket when delayed after-commit closing uses the revoked IDs', async () => {
    const old = await connect(company.tokens.e2!)
    const closed = once(old, 'close')
    const removed = await revokeUserWebSessions(testDb.db, actor('adm'), target())
    const fresh = await signIn()
    const newSocket = await connect(fresh.token)
    liveHub.closeSessions(removed)
    expect((await closed)[0]).toBe(SESSION_ENDED_CODE)
    expect(newSocket.readyState).toBe(1)
    expect((await rows()).sessions.map((row) => row.id)).toEqual([fresh.id])
  })

  it('logout-all uses the same atomic revocation while single logout closes only its session', async () => {
    const second = await signIn()
    await upsertSubscription(testDb.db, target(), subscription, actor('e2'))
    expect((await company.call('e2', 'POST', '/api/auth/logout')).statusCode).toBe(204)
    expect((await rows()).sessions.map((row) => row.id)).toEqual([second.id])
    expect((await rows()).push).toHaveLength(1)
    const response = await app.inject({ method: 'POST', url: '/api/auth/logout-all', cookies: { tm_session: second.token } })
    expect(response.statusCode).toBe(204)
    expect(await rows()).toEqual({ sessions: [], push: [] })
  })

  it('exposes the canonical helper without nesting a transaction or changing unrelated credentials', async () => {
    const removed = await testDb.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, target())).for('update')
      await assertLiveWebSession(tx, actor('e2'))
      return closeWebSessions(tx, target())
    })
    expect(removed).toEqual([company.sessionIds.e2])
  })
})
