import { accountActionMessage, ADMIN_RIGHT_KEYS, type CreateUserResponse, type RightsMap } from '@task-manager/shared/model'
import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { hashToken } from '../../auth'
import { adminJournal, invites, mcpKeys, oauthCodes, oauthTokens, pushSubscriptions, sessions, telegramLinkCodes, telegramLinks, users } from '../../db/schema'
import type { RequestActor } from '../../http/session'
import { consoleClient, issueTokens } from '../../mcp/oauth-store'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeUnit } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { NO_SIGN_IN_MESSAGE } from '../auth/password-link'
import { issuePasswordLink } from './service'

const PUBLIC_URL = 'http://localhost:5173'

/**
 * «Новый пароль», who may give the link (decisions 03.11, and «Полномочия вне списка 11 прав»): only an administrator or the owner,
 * the way «Сбросить вход» is given to an account that was signed into — and never to oneself, including the owner. What the link does
 * once the person uses it is in auth/password-link.test.ts; here only the giving: the rights, the refusals, the journal.
 */
describe.skipIf(!TEST_DATABASE_URL)('who gives the link for a new password', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const entries = () => testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))
  const give = (who: Person, id: string) => company.call(who, 'POST', `/api/users/${id}/password-link`)
  const linksOf = (id: string) => testDb.db.select().from(invites).where(and(eq(invites.userId, id), eq(invites.kind, 'password')))
  const row = async (id: string) => (await testDb.db.select().from(users).where(eq(users.id, id)))[0]!

  async function journaled<T>(act: () => Promise<T>): Promise<{ result: T; written: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length
    const result = await act()
    return { result, written: (await entries()).slice(before) }
  }

  /** A new person who has finished registration — a password and a code from the app (the secret is never read here). */
  async function registered(login: string, extra: object = {}): Promise<string> {
    const made = await company.call('o', 'POST', '/api/users', { login, firstName: 'Имя', lastName: login, managerId: ids().m2, ...extra })
    expect(made.statusCode, made.body).toBe(201)
    const id = made.json<CreateUserResponse>().user.id
    await testDb.db.update(users).set({ passwordHash: 'x', totpSecretEnc: 'secret', totpEnabled: true, lastLoginAt: new Date() }).where(eq(users.id, id))
    return id
  }

  it('is given by an administrator or the owner, with one entry in the journal and no refusal in it', async () => {
    const id = await registered('carl')
    const byAdmin = await journaled(() => give('adm', id))
    expect(byAdmin.result.statusCode, byAdmin.result.body).toBe(200)
    expect(byAdmin.result.json().inviteUrl).toMatch(/^http:\/\/localhost:5173\/password\/[\w-]{43}$/)
    expect(byAdmin.written).toHaveLength(1)
    expect(byAdmin.written[0]).toMatchObject({
      action: 'password_link_issued',
      actorId: ids().adm,
      actorName: 'ADM Тестов',
      targetKind: 'user',
      targetId: id,
      targetName: 'Имя carl',
      basis: 'администратор',
      before: null,
      after: null,
    })
    const byOwner = await journaled(() => give('o', id))
    expect(byOwner.result.statusCode).toBe(200)
    expect(byOwner.written[0]).toMatchObject({ action: 'password_link_issued', actorId: ids().o, basis: 'собственник' })
    expect(await linksOf(id), 'the owner’s link replaced the administrator’s').toHaveLength(1)
  })

  it('is not for the holder of right 10, of right 1, of right 4 or of every right without the switch — those who may reset a working account are not enough either', async () => {
    const id = await registered('dina')
    const everything = Object.fromEntries(ADMIN_RIGHT_KEYS.map((key) => [key, true])) as RightsMap
    for (const rights of [{ grant_rights: true }, { invite: true }, { block: true }, { invite: true, block: true, grant_rights: true }, everything]) {
      await grantPerson(testDb.db, ids().l2, rights)
      const refused = await journaled(() => give('l2', id))
      expect(refused.result.statusCode, Object.keys(rights).join()).toBe(403)
      expect(refused.result.json()).toMatchObject({ error: 'forbidden', message: accountActionMessage('password', 'admin_only') })
      expect(refused.written).toHaveLength(0)
    }
    await grantPerson(testDb.db, ids().l2, {})
    // A manager over the person, a peer and the person themselves: nothing in the tree gives it.
    for (const who of ['d2', 'm2', 'e3'] as const) expect((await give(who, id)).statusCode, who).toBe(403)
    expect(await linksOf(id)).toHaveLength(0)
  })

  it('takes the administrator’s power from a department as little as from a person: rights granted by the department are rights, not the switch', async () => {
    const id = await registered('egor')
    const unit = await makeUnit(testDb.db, 'Все права')
    await grantUnit(testDb.db, unit, ADMIN_RIGHT_KEYS)
    await testDb.db.update(users).set({ unitId: unit }).where(eq(users.id, ids().l2))
    expect((await give('l2', id)).statusCode).toBe(403)
    await testDb.db.update(users).set({ unitId: null }).where(eq(users.id, ids().l2))
  })

  it('is not given to oneself, including the owner, in its own words', async () => {
    const own = await journaled(() => give('adm', ids().adm))
    expect(own.result.statusCode).toBe(403)
    expect(own.result.json().message).toBe(accountActionMessage('password', 'own'))
    const ofOwner = await give('o', ids().o)
    expect(ofOwner.statusCode).toBe(403)
    expect(ofOwner.json().message).toBe(accountActionMessage('password', 'own'))
    expect(own.written).toHaveLength(0)
    expect(await linksOf(ids().o)).toHaveLength(0)
    expect(await linksOf(ids().adm)).toHaveLength(0)
  })

  it('is given to another administrator: equals do not outrank each other', async () => {
    const id = await registered('other.admin', { isAdmin: true })
    expect((await give('adm', id)).statusCode).toBe(200)
  })

  it('says 409 to a blocked account, to a new one and to one that was reset — after the rights, so an ordinary employee is told 403', async () => {
    const pendingId = (await company.call('adm', 'POST', '/api/users', { login: 'pending.one', firstName: 'Нов', lastName: 'Ичок', managerId: ids().m2 })).json<CreateUserResponse>().user.id
    const notYet = await journaled(() => give('adm', pendingId))
    expect(notYet.result.statusCode).toBe(409)
    expect(notYet.result.json()).toMatchObject({ error: 'conflict', message: NO_SIGN_IN_MESSAGE })
    expect(notYet.written).toHaveLength(0)
    expect((await give('l2', pendingId)).statusCode, 'an employee without the power is refused before the state is looked at').toBe(403)

    // x is blocked in the company; e1 has a password but no code from the app.
    const blocked = await give('adm', ids().x)
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().message).toBe('Пользователь отключён')
    expect((await give('adm', ids().e1)).statusCode, 'a password alone is not enough').toBe(409)

    const id = await registered('reset.one')
    expect((await company.call('adm', 'POST', `/api/users/${id}/invite`)).statusCode).toBe(200)
    expect((await give('adm', id)).statusCode).toBe(409)
    expect(await linksOf(id)).toHaveLength(0)

    expect((await company.call('adm', 'POST', '/api/users/not-a-uuid/password-link')).statusCode).toBe(404)
    expect((await company.call('adm', 'POST', '/api/users/00000000-0000-4000-8000-000000000000/password-link')).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `/api/users/${id}/password-link` })).statusCode).toBe(401)
  })

  it('asks the rights again inside the transaction: a request that still carries an administrator’s power it has lost is refused', async () => {
    const id = await registered('stale.one')
    const stale: RequestActor = { id: ids().l2, role: 'member', isAdmin: true, rights: [...ADMIN_RIGHT_KEYS], sessionId: company.sessionIds.l2! }
    await expect(issuePasswordLink(testDb.db, stale, id, { publicUrl: PUBLIC_URL })).rejects.toMatchObject({ status: 403 })
    expect(await linksOf(id)).toHaveLength(0)
    const current: RequestActor = { ...stale, id: ids().adm, sessionId: company.sessionIds.adm! }
    await expect(issuePasswordLink(testDb.db, current, id, { publicUrl: PUBLIC_URL })).resolves.toMatchObject({ inviteUrl: expect.stringContaining('/password/') })
  })

  it('closes nothing by itself: the person is still signed in, and so are their Telegram, assistants and pushes — until the link is used', async () => {
    const id = await registered('quiet.one')
    const token = 'quiet-session-token'
    await testDb.db.insert(sessions).values({ userId: id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
    const client = await consoleClient(testDb.db)
    await issueTokens(testDb.db, { clientRowId: client.id, userId: id, scope: null })
    await testDb.db.insert(mcpKeys).values({ userId: id, keyHash: 'key-quiet', label: 'ключ' })
    await testDb.db.insert(oauthCodes).values({ codeHash: 'code-quiet', clientId: client.id, userId: id, redirectUri: 'http://localhost/cb', codeChallenge: 'x', expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(telegramLinks).values({ userId: id, chatId: 7_200_001 })
    await testDb.db.insert(telegramLinkCodes).values({ codeHash: 'tg-quiet', userId: id, expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(pushSubscriptions).values({ userId: id, endpoint: 'https://push.example/quiet', p256dh: 'p', auth: 'a' })
    const ways = async () => ({
      sessions: (await testDb.db.select().from(sessions).where(eq(sessions.userId, id))).length,
      tokens: (await testDb.db.select().from(oauthTokens).where(eq(oauthTokens.userId, id))).filter((t) => t.revokedAt === null).length,
      keys: (await testDb.db.select().from(mcpKeys).where(eq(mcpKeys.userId, id))).filter((k) => k.revokedAt === null).length,
      codes: (await testDb.db.select().from(oauthCodes).where(eq(oauthCodes.userId, id))).length,
      telegram: (await testDb.db.select().from(telegramLinks).where(eq(telegramLinks.userId, id))).length,
      telegramCodes: (await testDb.db.select().from(telegramLinkCodes).where(eq(telegramLinkCodes.userId, id))).length,
      pushes: (await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, id))).length,
    })
    const before = await ways()
    expect(before).toEqual({ sessions: 1, tokens: 2, keys: 1, codes: 1, telegram: 1, telegramCodes: 1, pushes: 1 })
    const state = await row(id)
    expect((await give('adm', id)).statusCode).toBe(200)
    expect(await ways()).toEqual(before)
    const after = await row(id)
    expect({ hash: after.passwordHash, secret: after.totpSecretEnc, enabled: after.totpEnabled }).toEqual({
      hash: state.passwordHash,
      secret: state.totpSecretEnc,
      enabled: state.totpEnabled,
    })
  })

  it('shows the card whether the link applies, to anyone who may open the card', async () => {
    const id = await registered('card.one')
    const pendingId = (await company.call('adm', 'POST', '/api/users', { login: 'card.two', firstName: 'Нов', lastName: 'Ичок', managerId: ids().m2 })).json<CreateUserResponse>().user.id
    for (const who of ['adm', 'e3'] as const) {
      expect((await company.call(who, 'GET', `/api/users/${id}`)).json().signInSet, who).toBe(true)
      expect((await company.call(who, 'GET', `/api/users/${pendingId}`)).json().signInSet, who).toBe(false)
    }
    // e1 has a password and no code from the app: no link applies.
    expect((await company.call('adm', 'GET', `/api/users/${ids().e1}`)).json().signInSet).toBe(false)
    expect((await row(ids().e1)).passwordHash).not.toBeNull()
  })
})
