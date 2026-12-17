import { ADMIN_RIGHT_KEYS, CreateUserInput, type CreateUserResponse, type RightsMap } from '@task-manager/shared/model'
import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, invites, sessions, units, users } from '../../db/schema'
import type { RequestActor } from '../../http/session'
import { createCompany, type Company } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { grantPerson, makeUnit } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { inviteUser, issuePasswordLink, reissueInvite, updateUser } from './service'

const PUBLIC_URL = 'http://localhost:5173'
const ALL_RIGHTS = Object.fromEntries(ADMIN_RIGHT_KEYS.map((key) => [key, true])) as RightsMap

describe.skipIf(!TEST_DATABASE_URL)('owner and administrator account powers', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const ids = () => company.ids
  const row = async (id: string) => (await testDb.db.select().from(users).where(eq(users.id, id)))[0]!
  // The journal is append-only, including TRUNCATE. Fresh UUIDs isolate this case's actors without weakening that guard.
  const journal = () => testDb.db.select().from(adminJournal).where(inArray(adminJournal.actorId, Object.values(ids()))).orderBy(asc(adminJournal.id))
  const patch = (who: Parameters<Company['call']>[0], id: string, payload: object) => company.call(who, 'PATCH', `/api/users/${id}`, payload)

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL }), { db: testDb.db })
    await app.ready()
  }, 60_000)

  beforeEach(async () => {
    // This suite owns its throwaway database. Each case gets fresh people and credentials; old journal entries remain.
    await testDb.db.execute(sql`TRUNCATE users CASCADE`)
    company = await createCompany(testDb, app)
  })

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  it('keeps ordinary invitations available to an administrator and an invite-right holder, with omitted or false isAdmin', async () => {
    await grantPerson(testDb.db, ids().l2, { invite: true })
    for (const who of ['adm', 'l2'] as const) {
      for (const explicit of [false, true]) {
        const response = await company.call(who, 'POST', '/api/users', {
          login: `${who}.plain.${explicit}`, firstName: 'Имя', lastName: 'Тест', managerId: ids().m2,
          ...(explicit ? { isAdmin: false } : {}),
        })
        expect(response.statusCode, response.body).toBe(201)
        expect(response.json<CreateUserResponse>().user.isAdmin).toBe(false)
      }
    }
  })

  it('lets only the owner assign and remove the flag, including creation; rejects mixed forbidden changes atomically', async () => {
    await grantPerson(testDb.db, ids().l2, ALL_RIGHTS)
    for (const who of ['adm', 'l2'] as const) {
      const before = await row(ids().e3)
      const written = (await journal()).length
      const response = await patch(who, ids().e3, { isAdmin: true, firstName: 'Не записывать' })
      expect(response.statusCode, response.body).toBe(403)
      expect(await row(ids().e3)).toMatchObject({ isAdmin: before.isAdmin, firstName: before.firstName })
      const created = await company.call(who, 'POST', '/api/users', {
        login: `${who}.forbidden`, firstName: 'Имя', lastName: 'Тест', managerId: ids().m2, isAdmin: true,
      })
      expect(created.statusCode, created.body).toBe(403)
      expect(await testDb.db.select().from(users).where(eq(users.login, `${who}.forbidden`))).toHaveLength(0)
      expect(await journal()).toHaveLength(written)
    }
    const created = await company.call('o', 'POST', '/api/users', {
      login: 'owner.admin', firstName: 'Имя', lastName: 'Тест', managerId: ids().m2, isAdmin: true,
    })
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json<CreateUserResponse>().user.isAdmin).toBe(true)
    expect((await patch('o', ids().e3, { isAdmin: true })).statusCode).toBe(200)
    expect((await patch('adm', ids().e3, { isAdmin: false, firstName: 'Не записывать' })).statusCode).toBe(403)
    expect((await row(ids().e3)).isAdmin).toBe(true)
    expect((await patch('o', ids().e3, { isAdmin: false })).statusCode).toBe(200)
    expect((await patch('o', ids().o, { isAdmin: false })).statusCode).toBe(403)
    expect((await patch('adm', ids().adm, { isAdmin: false })).statusCode).toBe(403)
  })

  it('accepts a repeated flag with an authorized profile edit without handing out administrator powers', async () => {
    await grantPerson(testDb.db, ids().l2, { edit_profile: true })
    const response = await patch('l2', ids().e3, { firstName: 'Новое', isAdmin: false })
    expect(response.statusCode, response.body).toBe(200)
    expect(await row(ids().e3)).toMatchObject({ firstName: 'Новое', isAdmin: false })
    expect((await patch('adm', ids().e3, { firstName: 'Ещё', isAdmin: false })).statusCode).toBe(200)
    expect((await patch('e1', ids().e3, { firstName: 'Запрещено', isAdmin: false })).statusCode).toBe(403)
    expect((await patch('adm', ids().o, { firstName: 'Запрещено', isAdmin: true })).statusCode).toBe(403)
    expect((await journal()).map((entry) => entry.action)).toEqual(['user_updated', 'user_updated'])
  })

  it('checks the fresh real role and flag rather than a forged actor or eleven delegated rights', async () => {
    await grantPerson(testDb.db, ids().l2, ALL_RIGHTS)
    const forgedOwner: RequestActor = { id: ids().adm, role: 'owner', isAdmin: true, rights: [...ADMIN_RIGHT_KEYS], sessionId: company.sessionIds.adm! }
    await expect(updateUser(testDb.db, forgedOwner, ids().e3, { isAdmin: true })).rejects.toMatchObject({ status: 403 })
    await expect(inviteUser(testDb.db, forgedOwner, CreateUserInput.parse({
      login: 'forged.owner', firstName: 'Имя', lastName: 'Тест', managerId: ids().m2, isAdmin: true,
    }), { publicUrl: PUBLIC_URL })).rejects.toMatchObject({ status: 403 })
    expect(await testDb.db.select().from(users).where(eq(users.login, 'forged.owner'))).toHaveLength(0)
    const forgedAdmin: RequestActor = { ...forgedOwner, id: ids().l2, role: 'member', sessionId: company.sessionIds.l2! }
    await expect(reissueInvite(testDb.db, forgedAdmin, ids().o, { publicUrl: PUBLIC_URL })).rejects.toMatchObject({ status: 403 })
    await expect(issuePasswordLink(testDb.db, forgedAdmin, ids().o, { publicUrl: PUBLIC_URL })).rejects.toMatchObject({ status: 403 })
    for (const action of ['invite', 'password-link', 'disable', 'unblock']) {
      expect((await company.call('l2', 'POST', `/api/users/${ids().o}/${action}`)).statusCode, action).toBe(403)
    }
    expect((await row(ids().e3)).isAdmin).toBe(false)
    expect(await journal()).toHaveLength(0)
  })

  it('allows another administrator to issue the owner a new-password link and reset their login, while self-actions stay forbidden', async () => {
    await testDb.db.update(users).set({ totpEnabled: true, totpSecretEnc: 'fixture-secret', lastLoginAt: new Date() }).where(eq(users.id, ids().o))
    for (const who of ['o', 'adm'] as const) {
      for (const action of ['invite', 'password-link', 'disable', 'unblock']) {
        expect((await company.call(who, 'POST', `/api/users/${ids()[who]}/${action}`)).statusCode, `${who}: ${action}`).toBe(403)
      }
    }
    const password = await company.call('adm', 'POST', `/api/users/${ids().o}/password-link`)
    expect(password.statusCode, password.body).toBe(200)
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, ids().o))).toHaveLength(1)
    expect(await row(ids().o)).toMatchObject({ role: 'owner', isAdmin: true, totpEnabled: true, passwordHash: 'x' })
    const reset = await company.call('adm', 'POST', `/api/users/${ids().o}/invite`)
    expect(reset.statusCode, reset.body).toBe(200)
    expect(await row(ids().o)).toMatchObject({ role: 'owner', isAdmin: true, totpEnabled: false, passwordHash: null })
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, ids().o))).toHaveLength(0)
    expect((await journal()).map((entry) => [entry.action, entry.actorId, entry.targetId])).toEqual([
      ['password_link_issued', ids().adm, ids().o], ['invite_reissued', ids().adm, ids().o],
    ])
    expect((await testDb.db.select().from(invites).where(eq(invites.userId, ids().o))).map((link) => link.kind)).toEqual(['invite'])
  })

  it('preserves structural guards for owner and admin targets and permits returning an owner whose structure is valid', async () => {
    const headed = await makeUnit(testDb.db, 'Глава')
    await testDb.db.update(units).set({ headUserId: ids().o }).where(eq(units.id, headed))
    expect((await company.call('adm', 'POST', `/api/users/${ids().o}/disable`)).json().error).toBe('unit_head_active')
    await testDb.db.update(units).set({ headUserId: null }).where(eq(units.id, headed))
    expect((await company.call('adm', 'POST', `/api/users/${ids().o}/disable`)).json().error).toBe('has_subordinates')
    await testDb.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, ids().o))
    const back = await company.call('adm', 'POST', `/api/users/${ids().o}/unblock`)
    expect(back.statusCode, back.body).toBe(200)
    expect((await row(ids().o)).disabledAt).toBeNull()
    await testDb.db.update(users).set({ managerId: ids().adm }).where(eq(users.id, ids().e3))
    expect((await company.call('o', 'POST', `/api/users/${ids().adm}/disable`)).json().error).toBe('has_subordinates')
  })

  it.each([false, true])('rechecks a repeated isAdmin=%s after a concurrent owner toggle and rejects the entire profile patch', async (initial) => {
    if (initial) expect((await patch('o', ids().e3, { isAdmin: true })).statusCode).toBe(200)
    const before = await row(ids().e3)
    const count = (await journal()).length
    const gate = await holdLock(testDb, 'SELECT id FROM users WHERE id = $1 FOR UPDATE', [ids().e3])
    let toggle: ReturnType<Company['call']> | undefined
    let editing: ReturnType<Company['call']> | undefined
    try {
      toggle = observed(patch('o', ids().e3, { isAdmin: !initial }))
      await waitForLockWaiters(testDb, 1)
      editing = observed(patch('adm', ids().e3, { isAdmin: initial, firstName: 'Не записывать' }))
      await waitForLockWaiters(testDb, 2)
    } finally {
      await gate.release()
    }
    expect((await toggle!).statusCode).toBe(200)
    expect((await editing!).statusCode).toBe(403)
    expect(await row(ids().e3)).toMatchObject({ isAdmin: !initial, firstName: before.firstName })
    expect(await journal()).toHaveLength(count + 1)
  })

  it('rechecks a waiting administrator after the owner demotes them before they can reset the owner', async () => {
    const gate = await holdLock(testDb, 'SELECT id FROM users WHERE id = $1 FOR UPDATE', [ids().adm])
    let demotion: ReturnType<Company['call']> | undefined
    let reset: ReturnType<Company['call']> | undefined
    try {
      demotion = observed(patch('o', ids().adm, { isAdmin: false }))
      await waitForLockWaiters(testDb, 1)
      reset = observed(company.call('adm', 'POST', `/api/users/${ids().o}/invite`))
      await waitForLockWaiters(testDb, 2)
    } finally {
      await gate.release()
    }
    expect((await demotion!).statusCode).toBe(200)
    expect((await reset!).statusCode).toBe(403)
    expect((await row(ids().o)).passwordHash).toBe('x')
    expect(await journal()).toHaveLength(1)
  })
})
