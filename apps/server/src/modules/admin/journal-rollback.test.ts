import { asc, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, chats, invites, offices, sessions, units, users } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { grantUnit, makeOffice, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

/**
 * A change never goes without its entry: when the journal cannot take the entry, the change is taken back and
 * nothing is left half done. Each action of the journal is made to fail at its entry and the state is looked at after.
 */
describe.skipIf(!TEST_DATABASE_URL)('the journal and its change are one', { timeout: 120_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string
  let officeId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    unitId = await makeUnit(testDb.db, 'Склад')
    officeId = await makeOffice(testDb.db, 'Офис')
    await place(testDb.db, company.ids.e1, { unitId, officeId })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const journalSize = async () => (await testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))).length

  /** Runs `request` while the journal refuses entries of `action`: the answer is a failure and the journal did not grow. */
  async function failsAt(action: string, request: () => Promise<LightMyRequestResponse>): Promise<void> {
    const before = await journalSize()
    await testDb.db.execute(sql.raw(`ALTER TABLE admin_journal ADD CONSTRAINT refuses_${action} CHECK (action <> '${action}') NOT VALID`))
    try {
      expect((await request()).statusCode, action).toBe(500)
    } finally {
      await testDb.db.execute(sql.raw(`ALTER TABLE admin_journal DROP CONSTRAINT refuses_${action}`))
    }
    expect(await journalSize(), `${action}: no entry`).toBe(before)
  }

  const call = (who: Parameters<Company['call']>[0], method: Parameters<Company['call']>[1], url: string, payload?: object) =>
    company.call(who, method, url, payload)

  it('places: nothing is created, renamed or deleted, nobody is left without their department', async () => {
    await failsAt('unit_created', () => call('adm', 'POST', '/api/units', { name: 'Откат' }))
    await failsAt('office_created', () => call('adm', 'POST', '/api/offices', { name: 'Откат' }))
    expect(await testDb.db.select().from(units).where(eq(units.name, 'Откат'))).toHaveLength(0)
    expect(await testDb.db.select().from(offices).where(eq(offices.name, 'Откат'))).toHaveLength(0)

    await failsAt('unit_renamed', () => call('adm', 'PATCH', `/api/units/${unitId}`, { name: 'Другое' }))
    await failsAt('office_renamed', () => call('adm', 'PATCH', `/api/offices/${officeId}`, { name: 'Другое' }))
    expect((await testDb.db.select().from(units).where(eq(units.id, unitId)))[0]!.name).toBe('Склад')
    expect((await testDb.db.select().from(offices).where(eq(offices.id, officeId)))[0]!.name).toBe('Офис')

    await failsAt('unit_deleted', () => call('adm', 'DELETE', `/api/units/${unitId}`, { confirmPeople: 1 }))
    await failsAt('office_deleted', () => call('adm', 'DELETE', `/api/offices/${officeId}`, { confirmPeople: 1 }))
    const e1 = (await testDb.db.select().from(users).where(eq(users.id, ids().e1)))[0]!
    expect({ unitId: e1.unitId, officeId: e1.officeId }).toEqual({ unitId, officeId })

    await grantUnit(testDb.db, unitId, ['invite'])
    await failsAt('unit_rights_changed', () => call('adm', 'PUT', `/api/units/${unitId}/rights`, { rights: ['see_pulse'] }))
    expect((await testDb.db.select().from(units).where(eq(units.id, unitId)))[0]!.adminRights).toEqual({ invite: true })

    // The office of the manager is not given to the people below: the update is taken back with the entry.
    await testDb.db.update(users).set({ officeId }).where(eq(users.id, ids().d1))
    await failsAt('offices_filled', () => call('adm', 'POST', '/api/admin/offices/fill-from-managers'))
    expect((await testDb.db.select().from(users).where(eq(users.id, ids().m1)))[0]!.officeId).toBeNull()
  })

  it('people: nobody is blocked, returned, reset, invited or made an administrator without the entry', async () => {
    await failsAt('user_blocked', () => call('adm', 'POST', `/api/users/${ids().e2}/disable`))
    const e2 = (await testDb.db.select().from(users).where(eq(users.id, ids().e2)))[0]!
    expect(e2.disabledAt).toBeNull()
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, ids().e2))).toHaveLength(1)
    expect((await call('e2', 'GET', '/api/workspace')).statusCode, 'the session still works').toBe(200)

    await failsAt('user_unblocked', () => call('adm', 'POST', `/api/users/${ids().x}/unblock`))
    expect((await testDb.db.select().from(users).where(eq(users.id, ids().x)))[0]!.disabledAt).not.toBeNull()

    await failsAt('invite_reissued', () => call('adm', 'POST', `/api/users/${ids().e3}/invite`))
    const e3 = (await testDb.db.select().from(users).where(eq(users.id, ids().e3)))[0]!
    expect(e3.passwordHash).toBe('x')
    expect((await call('e3', 'GET', '/api/workspace')).statusCode, 'the sign-in is not reset').toBe(200)

    // «Новый пароль»: e3 gets a code from the app, which the link needs; the link is not made without its entry.
    await testDb.db.update(users).set({ totpSecretEnc: 'secret', totpEnabled: true }).where(eq(users.id, ids().e3))
    await failsAt('password_link_issued', () => call('adm', 'POST', `/api/users/${ids().e3}/password-link`))
    expect(await testDb.db.select().from(invites).where(eq(invites.userId, ids().e3))).toHaveLength(0)

    await failsAt('user_invited', () => call('adm', 'POST', '/api/users', { login: 'ghost', firstName: 'Приз', lastName: 'Рак', managerId: ids().m2 }))
    expect(await testDb.db.select().from(users).where(eq(users.login, 'ghost'))).toHaveLength(0)

    await failsAt('admin_changed', () => call('o', 'PATCH', `/api/users/${ids().e3}`, { isAdmin: true }))
    expect((await testDb.db.select().from(users).where(eq(users.id, ids().e3)))[0]!.isAdmin).toBe(false)
  })

  it('groups: a group is not deleted or restored without the entry', async () => {
    const made = await call('e1', 'POST', '/api/chats', { title: 'Откатная', memberIds: [ids().e2] })
    const chatId = made.json<{ id: string }>().id
    await failsAt('group_deleted', () => call('adm', 'DELETE', `/api/admin/chats/${chatId}`))
    expect((await testDb.db.select().from(chats).where(eq(chats.id, chatId)))[0]!.deletedAt).toBeNull()

    expect((await call('adm', 'DELETE', `/api/admin/chats/${chatId}`)).statusCode).toBe(204)
    await failsAt('group_restored', () => call('adm', 'POST', `/api/chats/${chatId}/restore`))
    expect((await testDb.db.select().from(chats).where(eq(chats.id, chatId)))[0]!.deletedAt).not.toBeNull()
    expect((await testDb.db.select().from(chats).where(isNull(chats.deletedAt))).map((row) => row.id)).not.toContain(chatId)
  })
})
