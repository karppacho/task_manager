import { RIGHTS_CHANGE_MESSAGES, type CreateUserResponse, type PersonRightsDto, type PlaceDto, type UserDto } from '@task-manager/shared/model'
import { asc, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, units, users } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeUnit, place } from '../../test/rights'
import type { RequestActor } from '../../http/session'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { updateUser } from '../people/service'
import { setPersonRights } from './service'

/**
 * Handing out rights (decision 2, tasks): who may change whose rights, the «Администратор» switch, the rights of a
 * department, and the people moved into or out of a department that grants some. Every change writes exactly one
 * entry to the admin journal, a refusal none. `m1` is the one who hands out rights (10) and holds one more (1).
 */
describe.skipIf(!TEST_DATABASE_URL)('handing out rights', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    unitId = await makeUnit(testDb.db, 'Кадры')
    await grantPerson(testDb.db, company.ids.m1, { grant_rights: true, invite: true })
    // Holds a right m1 does not: a person m1 may not touch.
    await grantPerson(testDb.db, company.ids.e2, { see_all_tasks: true })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const putRights = (who: Person, target: Person, rights: Record<string, boolean | null>) =>
    company.call(who, 'PUT', `/api/users/${ids()[target]}/rights`, { rights })
  const entries = () => testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))
  const personalOf = async (target: Person) =>
    (await testDb.db.select({ adminRights: users.adminRights }).from(users).where(eq(users.id, ids()[target])))[0]!.adminRights

  /** Runs `act` and returns what it wrote to the journal. */
  async function journaled<T>(act: () => Promise<T>): Promise<{ result: T; written: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length
    const result = await act()
    return { result, written: (await entries()).slice(before) }
  }

  it('shows a person’s rights to whoever hands out rights, and to nobody else', async () => {
    expect((await company.call('e1', 'GET', `/api/users/${ids().e2}/rights`)).statusCode).toBe(403)
    const shown = await company.call('m1', 'GET', `/api/users/${ids().e2}/rights`)
    expect(shown.statusCode, shown.body).toBe(200)
    expect(shown.json<PersonRightsDto>()).toEqual({ userId: ids().e2, isAdmin: false, personal: { see_all_tasks: true }, fromUnit: [], effective: ['see_all_tasks'] })
    expect((await company.call('m1', 'GET', `/api/users/${ids().adm}/rights`)).json<PersonRightsDto>()).toMatchObject({ isAdmin: true, personal: {} })
    expect((await company.call('m1', 'GET', `/api/users/${ids().adm}/rights`)).json<PersonRightsDto>().effective).toHaveLength(11)
    expect((await company.call('m1', 'GET', '/api/users/not-a-uuid/rights')).statusCode).toBe(404)
    expect((await company.call('m1', 'GET', '/api/users/00000000-0000-4000-8000-000000000000/rights')).statusCode).toBe(404)
  })

  it('requires full task visibility to grant a selection and preserves it through other rights changes', async () => {
    const url = `/api/users/${ids().z}/rights`
    const selection = { mode: 'selected', scope: { unitIds: [unitId], officeIds: [] } }
    const input = { rights: {}, taskVisibility: selection }
    expect((await company.call('m1', 'PUT', url, input)).statusCode).toBe(403)

    const { result, written } = await journaled(() => company.call('o', 'PUT', url, input))
    expect(result.statusCode).toBe(200)
    expect(result.json<PersonRightsDto>()).toMatchObject({
      personal: { see_all_tasks: false }, effective: [], taskVisibility: selection,
    })
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      before: { taskVisibility: { mode: 'inherit' } }, after: { taskVisibility: selection },
    })
    expect((await putRights('o', 'z', { invite: true })).json<PersonRightsDto>().taskVisibility).toEqual(selection)
    expect((await putRights('o', 'z', { see_all_tasks: false })).json<PersonRightsDto>().taskVisibility).toBeUndefined()
    expect((await putRights('o', 'z', { see_all_tasks: null, invite: null })).statusCode).toBe(200)
  })

  it('lets rights go only to those who hand out rights, only the ones the giver holds, and writes one entry', async () => {
    const { result, written } = await journaled(() => putRights('m1', 'e1', { invite: true }))
    expect(result.statusCode, result.body).toBe(200)
    expect(result.json<PersonRightsDto>()).toMatchObject({ personal: { invite: true }, effective: ['invite'] })
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      action: 'rights_changed',
      actorId: ids().m1,
      actorName: 'M1 Тестов',
      targetKind: 'user',
      targetId: ids().e1,
      targetName: 'E1 Тестов',
      before: { rights: {} },
      after: { rights: { invite: true } },
      basis: 'право 10',
    })

    // The owner does it in their own words.
    const byOwner = await journaled(() => putRights('o', 'e1', { invite: null, set_hot: true }))
    expect(byOwner.result.statusCode, byOwner.result.body).toBe(200)
    expect(byOwner.written[0]).toMatchObject({ basis: 'собственник', before: { rights: { invite: true } }, after: { rights: { set_hot: true } } })
    expect(await personalOf('e1')).toEqual({ set_hot: true })
    // A right the giver holds is theirs to take away too.
    expect((await putRights('o', 'e1', { set_hot: null })).statusCode).toBe(200)
    expect(await personalOf('e1')).toEqual({})
  })

  it('refuses, with its own words and no entry: no right 10, one’s own, the owner’s, a stronger person’s, a right not held', async () => {
    const cases: [string, Person, Person, Record<string, boolean | null>, keyof typeof RIGHTS_CHANGE_MESSAGES | null][] = [
      // Stopped at the door of the route: no right 10, no words about whose rights.
      ['without right 10', 'e1', 'e3', { invite: true }, null],
      ['one’s own', 'm1', 'm1', { invite: false }, 'own'],
      ['the owner’s', 'm1', 'o', { invite: true }, 'owner'],
      ['the owner’s, by an administrator', 'adm', 'o', { invite: true }, 'owner'],
      ['someone who holds what the giver lacks', 'm1', 'e2', { see_all_tasks: false }, 'stronger'],
      ['a right the giver does not hold', 'm1', 'e3', { see_pulse: true }, 'not_held'],
      ['a «нет» about a right the giver does not hold', 'm1', 'e3', { see_pulse: false }, 'not_held'],
    ]
    for (const [label, who, target, rights, why] of cases) {
      const { result, written } = await journaled(() => putRights(who, target, rights))
      expect(result.statusCode, label).toBe(403)
      expect(result.json(), label).toMatchObject({ error: 'forbidden', ...(why ? { message: RIGHTS_CHANGE_MESSAGES[why] } : {}) })
      expect(written, label).toHaveLength(0)
    }
    expect(await personalOf('e3')).toEqual({})
    expect(await personalOf('e2')).toEqual({ see_all_tasks: true })
  })

  it('treats the same values as no change, and rejects what is not a right', async () => {
    const same = await journaled(() => putRights('m1', 'e3', { invite: null }))
    expect(same.result.statusCode).toBe(200)
    expect(same.written).toHaveLength(0)
    expect((await putRights('m1', 'e3', { bogus: true })).statusCode).toBe(400)
    expect((await putRights('m1', 'e3', { invite: 'yes' as never })).statusCode).toBe(400)
    expect((await company.call('m1', 'PUT', `/api/users/${ids().e3}/rights`, { rights: [] })).statusCode).toBe(400)
    expect((await company.call('m1', 'PUT', `/api/users/${ids().e3}/rights`)).statusCode).toBe(400)
    expect((await company.call('m1', 'PUT', '/api/users/not-a-uuid/rights', { rights: { invite: true } })).statusCode).toBe(404)
  })

  it('asks for the giver’s rights again inside the transaction: a right taken away while the request was on its way is not used', async () => {
    // A request that started when m1 still held right 10 and carries it, while the database no longer says so.
    const stale: RequestActor = { id: ids().m1, role: 'member', isAdmin: false, rights: ['grant_rights', 'invite', 'edit_profile', 'set_structure'], sessionId: company.sessionIds.m1! }
    await grantPerson(testDb.db, ids().m1, {})
    const before = (await entries()).length
    await expect(setPersonRights(testDb.db, stale, ids().e3, { rights: { invite: true } })).rejects.toMatchObject({ status: 403 })
    await expect(updateUser(testDb.db, stale, ids().e3, { lastName: 'Подлог' })).rejects.toMatchObject({ status: 403 })
    await expect(updateUser(testDb.db, stale, ids().e3, { isAdmin: true })).rejects.toMatchObject({ status: 403 })
    expect(await personalOf('e3')).toEqual({})
    expect((await entries()).length).toBe(before)
    await grantPerson(testDb.db, ids().m1, { grant_rights: true, invite: true })
  })

  it('leaves no change without its entry: a journal that cannot be written takes the change back', async () => {
    // NOT VALID: the entries already there are not checked, every new one is.
    await testDb.db.execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT journal_refuses CHECK (action <> 'rights_changed') NOT VALID`)
    try {
      const { result, written } = await journaled(() => putRights('m1', 'e3', { invite: true }))
      expect(result.statusCode).toBe(500)
      expect(written).toHaveLength(0)
      expect(await personalOf('e3')).toEqual({})
    } finally {
      await testDb.db.execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT journal_refuses`)
    }
    expect((await putRights('m1', 'e3', { invite: true })).statusCode).toBe(200)
    expect((await putRights('m1', 'e3', { invite: null })).statusCode).toBe(200)
  })

  describe('«Администратор»', () => {
    const patchAdmin = (who: Person, target: Person, isAdmin: boolean) => company.call(who, 'PATCH', `/api/users/${ids()[target]}`, { isAdmin })

    it('is switched by the owner only; the switch clears the person’s own settings', async () => {
      await grantPerson(testDb.db, ids().e1, {})
      await putRights('m1', 'e1', { invite: true })
      // Right 10 alone is not enough; nor is anything else a non-administrator holds.
      expect((await patchAdmin('m1', 'e1', true)).json()).toMatchObject({ error: 'forbidden', message: RIGHTS_CHANGE_MESSAGES.admin_only })
      expect((await patchAdmin('e1', 'e3', true)).statusCode).toBe(403)

      const promoted = await journaled(() => patchAdmin('o', 'e1', true))
      expect(promoted.result.statusCode, promoted.result.body).toBe(200)
      expect(promoted.result.json<UserDto>().isAdmin).toBe(true)
      expect(promoted.written.map((entry) => [entry.action, entry.basis])).toEqual([['admin_changed', 'собственник']])
      // Switching it on clears the person’s own settings, and the entry lists what was cleared.
      expect(promoted.written[0]).toMatchObject({ before: { isAdmin: false, rights: { invite: true } }, after: { isAdmin: true }, targetId: ids().e1 })
      expect(await personalOf('e1')).toEqual({})
      // Nothing to clear: nothing listed.
      const bare = await journaled(() => patchAdmin('o', 'e3', true))
      expect(bare.result.statusCode, bare.result.body).toBe(200)
      expect(bare.written[0]!.before).toEqual({ isAdmin: false })
      expect((await patchAdmin('o', 'e3', false)).statusCode).toBe(200)
      const shown = (await company.call('adm', 'GET', `/api/users/${ids().e1}/rights`)).json<PersonRightsDto>()
      expect(shown).toMatchObject({ isAdmin: true, personal: {} })
      expect(shown.effective).toHaveLength(11)
      // An administrator keeps no settings of their own: say so, not a database error.
      const settings = await putRights('adm', 'e1', { invite: false })
      expect(settings.statusCode).toBe(409)
      expect(settings.json().error).toBe('conflict')

      const demoted = await journaled(() => patchAdmin('o', 'e1', false))
      expect(demoted.result.statusCode, demoted.result.body).toBe(200)
      expect(demoted.written).toHaveLength(1)
      expect(demoted.written[0]).toMatchObject({ action: 'admin_changed', basis: 'собственник', before: { isAdmin: true }, after: { isAdmin: false } })
      expect((await company.call('e1', 'GET', '/api/workspace')).json<{ me: UserDto }>().me.rights).toEqual([])
    })

    it('is not switched on oneself, on the owner, or by someone who is not above it; the same value is no change', async () => {
      const own = await journaled(() => patchAdmin('adm', 'adm', false))
      expect(own.result.statusCode).toBe(403)
      expect(own.result.json().message).toBe(RIGHTS_CHANGE_MESSAGES.own)
      expect((await patchAdmin('adm', 'o', false)).json().message).toBe(RIGHTS_CHANGE_MESSAGES.owner)
      expect(own.written).toHaveLength(0)
      const same = await journaled(() => patchAdmin('adm', 'e3', false))
      expect(same.result.statusCode).toBe(200)
      expect(same.written).toHaveLength(0)
    })

    it('is handed out at an invitation by the owner only, and recorded with the invitation', async () => {
      const refused = await journaled(() =>
        company.call('m1', 'POST', '/api/users', { login: 'asks.admin', firstName: 'А', lastName: 'Б', managerId: ids().m2, isAdmin: true }),
      )
      expect(refused.result.statusCode).toBe(403)
      expect(refused.written).toHaveLength(0)
      const made = await journaled(() =>
        company.call('o', 'POST', '/api/users', { login: 'new.admin', firstName: 'А', lastName: 'Б', managerId: ids().m2, isAdmin: true }),
      )
      expect(made.result.statusCode, made.result.body).toBe(201)
      expect(made.result.json<CreateUserResponse>().user.isAdmin).toBe(true)
      expect(made.written).toHaveLength(1)
      expect(made.written[0]).toMatchObject({
        action: 'user_invited',
        // Only the owner can include the administrator switch in an invitation.
        basis: 'собственник',
        after: { login: 'new.admin', managerName: 'M2 Тестов', isAdmin: true, unitName: null, officeName: null },
      })
    })
  })

  describe('the rights of a department', () => {
    const putUnit = (who: Person, unit: string, rights: string[]) => company.call(who, 'PUT', `/api/units/${unit}/rights`, { rights })

    it('are handed out by those who hand out rights, only ones they hold — also when taken away', async () => {
      await place(testDb.db, ids().e1, { unitId })
      expect((await putUnit('e1', unitId, ['invite'])).statusCode).toBe(403)

      const given = await journaled(() => putUnit('m1', unitId, ['invite']))
      expect(given.result.statusCode, given.result.body).toBe(200)
      expect(given.result.json<PlaceDto>()).toMatchObject({ id: unitId, name: 'Кадры', people: 1, rights: ['invite'] })
      expect(given.written).toHaveLength(1)
      expect(given.written[0]).toMatchObject({ action: 'unit_rights_changed', targetKind: 'unit', targetId: unitId, targetName: 'Кадры', before: { rights: [] }, after: { rights: ['invite'] }, basis: 'право 10' })
      // The people of the department hold it from the next request.
      expect((await company.call('e1', 'GET', '/api/workspace')).json<{ me: UserDto }>().me.rights).toEqual(['invite'])

      // A right m1 lacks: neither given nor taken away.
      expect((await putUnit('m1', unitId, ['invite', 'see_all_tasks'])).statusCode).toBe(403)
      expect((await putUnit('adm', unitId, ['invite', 'see_all_tasks'])).statusCode).toBe(200)
      const kept = await journaled(() => putUnit('m1', unitId, ['invite', 'see_all_tasks']))
      expect(kept.result.statusCode, 'the same set is no change').toBe(200)
      expect(kept.written).toHaveLength(0)
      expect((await putUnit('m1', unitId, ['invite'])).statusCode, 'drops a right m1 lacks').toBe(403)
      // Dropping a right m1 holds, but e1 holds one m1 lacks through the department: out of m1’s reach (security review).
      const outranked = await journaled(() => putUnit('m1', unitId, ['see_all_tasks']))
      expect(outranked.result.statusCode).toBe(403)
      expect(outranked.result.json().message).toBe('В отделе есть сотрудник с правами, которых нет у вас (E1 Тестов): менять права отдела нельзя')
      expect(outranked.written).toHaveLength(0)
      expect((await putUnit('adm', unitId, ['invite'])).statusCode).toBe(200)
      const narrowed = await putUnit('m1', unitId, [])
      expect(narrowed.statusCode, 'drops only a right m1 holds, and nobody in the department is beyond m1').toBe(200)
      expect(narrowed.json<PlaceDto>().rights).toEqual([])

      expect((await putUnit('m1', unitId, ['bogus'])).statusCode).toBe(400)
      expect((await putUnit('m1', '00000000-0000-4000-8000-000000000000', [])).statusCode).toBe(404)
      expect((await putUnit('adm', unitId, [])).statusCode).toBe(200)
      expect((await company.call('e1', 'GET', '/api/workspace')).json<{ me: UserDto }>().me.rights).toEqual([])
    })

    it('are not for changing while a person of the department holds a right the changer lacks — unless their own setting decides that right, or they are an administrator — and not for deleting either', async () => {
      const control = await makeUnit(testDb.db, 'Контроль')
      await grantUnit(testDb.db, control, ['invite'])
      // e2 and the blocked x hold see_pulse of their own, which m1 (rights 10 and 1) lacks.
      await place(testDb.db, ids().e2, { unitId: control })
      await place(testDb.db, ids().x, { unitId: control })
      await grantPerson(testDb.db, ids().e2, { see_pulse: true })
      const named = (who: string) => `В отделе есть сотрудник с правами, которых нет у вас (${who}): менять права отдела нельзя`

      const refused = await journaled(() => putUnit('m1', control, []))
      expect(refused.result.statusCode).toBe(403)
      expect(refused.result.json().message).toBe(named('E2 Тестов'))
      expect(refused.written).toHaveLength(0)
      expect((await putUnit('adm', control, ['invite'])).statusCode, 'an administrator is not outranked').toBe(200)

      // The person’s own «да» or «нет» on that right decides it: the department’s change does not touch them.
      await grantPerson(testDb.db, ids().e2, { see_pulse: true, invite: false })
      // …but the disabled x has no setting and holds see_pulse too: the department waits for them, so they count.
      await grantPerson(testDb.db, ids().x, { see_pulse: true })
      expect((await putUnit('m1', control, [])).json().message).toBe(named('X Тестов'))
      await grantPerson(testDb.db, ids().x, { see_pulse: true, invite: true })
      const free = await putUnit('m1', control, [])
      expect(free.statusCode, free.body).toBe(200)

      // An administrator among the people is not looked at (they hold everything either way).
      await grantUnit(testDb.db, control, ['invite'])
      await grantPerson(testDb.db, ids().x, {})
      await grantPerson(testDb.db, ids().e2, {})
      expect((await company.call('o', 'PATCH', `/api/users/${ids().e2}`, { isAdmin: true })).statusCode).toBe(200)
      expect((await putUnit('m1', control, [])).statusCode).toBe(200)
      expect((await company.call('o', 'PATCH', `/api/users/${ids().e2}`, { isAdmin: false })).statusCode).toBe(200)

      // Deleting the department is changing its rights to nothing: the same rule, with the same words.
      await grantUnit(testDb.db, control, ['invite'])
      await grantPerson(testDb.db, ids().e2, { see_pulse: true })
      await grantPerson(testDb.db, ids().d1, { manage_units: true, invite: true })
      const active = (await company.call('d1', 'GET', '/api/admin/places')).json<{ units: PlaceDto[] }>().units.find((u) => u.id === control)!.people
      expect(active, 'e2 only: x is blocked').toBe(1)
      const deleteIt = () => company.call('d1', 'DELETE', `/api/units/${control}`, { confirmPeople: active })
      const noDelete = await journaled(deleteIt)
      expect(noDelete.result.statusCode, noDelete.result.body).toBe(403)
      expect(noDelete.result.json().message).toBe(named('E2 Тестов'))
      expect(noDelete.written).toHaveLength(0)
      expect(await testDb.db.select().from(units).where(eq(units.id, control))).toHaveLength(1)
      // e2’s own «нет» on the right the department grants: nobody is beyond d1 now, the department may go.
      await grantPerson(testDb.db, ids().e2, { see_pulse: true, invite: false })
      const gone = await journaled(deleteIt)
      expect(gone.result.statusCode, gone.result.body).toBe(204)
      expect(gone.written[0]).toMatchObject({ action: 'unit_deleted', targetName: 'Контроль', after: { people: 1, disabledPeople: 1 } })
      await grantPerson(testDb.db, ids().d1, {})
      await grantPerson(testDb.db, ids().e2, {})
    })

    it('are not for moving a person who holds a right the mover lacks into or out of a department that grants one — and a person whose rights do not change is a plain move', async () => {
      const lab = await makeUnit(testDb.db, 'Лаборатория')
      await grantUnit(testDb.db, lab, ['invite'])
      // p is in d1’s branch (d1 may move them), holds see_pulse of their own; d1 holds invite, not see_pulse.
      const made = await company.call('adm', 'POST', '/api/users', { login: 'lab.person', firstName: 'Лаб', lastName: 'Человек', managerId: ids().m1 })
      expect(made.statusCode, made.body).toBe(201)
      const p = made.json<CreateUserResponse>().user.id
      await grantPerson(testDb.db, p, { see_pulse: true })
      const move = (who: Person, unit: string | null) => company.call(who, 'PATCH', `/api/users/${p}`, { unitId: unit })

      await grantPerson(testDb.db, ids().d1, { invite: true })
      const into = await journaled(() => move('d1', lab))
      expect(into.result.statusCode).toBe(403)
      expect(into.result.json().message).toBe(RIGHTS_CHANGE_MESSAGES.stronger)
      expect(into.written).toHaveLength(0)
      expect((await move('adm', lab)).statusCode, 'an administrator is not outranked').toBe(200)
      const out = await move('d1', null)
      expect(out.statusCode).toBe(403)
      expect(out.json().message).toBe(RIGHTS_CHANGE_MESSAGES.stronger)

      // Holding what the person holds, d1 moves them both ways.
      await grantPerson(testDb.db, ids().d1, { invite: true, see_pulse: true })
      expect((await move('d1', null)).statusCode).toBe(200)
      expect((await move('d1', lab)).statusCode).toBe(200)

      // The person’s own setting decides the right the department grants: then the move changes nothing they hold.
      await grantPerson(testDb.db, ids().d1, { invite: true })
      await grantPerson(testDb.db, p, { see_pulse: true, invite: false })
      expect((await move('d1', null)).statusCode, 'invite: false is theirs, the department does not grant it to them').toBe(200)
      expect((await move('d1', lab)).statusCode).toBe(200)
      await grantPerson(testDb.db, ids().d1, {})
    })

    it('are handed out by moving people too: into a department, out of it, or by deleting it — only the rights the mover holds', async () => {
      const analysts = await makeUnit(testDb.db, 'Аналитики')
      await grantUnit(testDb.db, analysts, ['see_all_tasks'])
      // d1 is above e1 and may move them; the department grants a right d1 lacks.
      expect((await company.call('d1', 'PATCH', `/api/users/${ids().e1}`, { unitId: analysts })).statusCode).toBe(403)
      const invite = { login: 'analyst.hire', firstName: 'А', lastName: 'Б', unitId: analysts }
      expect((await company.call('d1', 'POST', '/api/users', invite)).statusCode).toBe(403)

      await grantPerson(testDb.db, ids().d1, { see_all_tasks: true })
      const moved = await journaled(() => company.call('d1', 'PATCH', `/api/users/${ids().e1}`, { unitId: analysts }))
      expect(moved.result.statusCode, moved.result.body).toBe(200)
      expect(moved.written).toHaveLength(1)
      expect(moved.written[0]).toMatchObject({ action: 'user_updated', basis: 'по структуре', before: { unitId: unitId, unitName: 'Кадры' }, after: { unitId: analysts, unitName: 'Аналитики' } })
      expect((await company.call('d1', 'POST', '/api/users', invite)).statusCode).toBe(201)
      expect((await company.call('e1', 'GET', '/api/workspace')).json<{ me: UserDto }>().me.rights).toEqual(['see_all_tasks'])

      // Out of it, and the department deleted: the right is lost by the people in it, so the same holds.
      await grantPerson(testDb.db, ids().d1, {})
      expect((await company.call('d1', 'PATCH', `/api/users/${ids().e1}`, { unitId })).statusCode).toBe(403)
      await grantPerson(testDb.db, ids().d1, { manage_units: true })
      const people = (await company.call('d1', 'GET', '/api/admin/places')).json<{ units: PlaceDto[] }>().units.find((u) => u.id === analysts)!.people
      const deleted = await company.call('d1', 'DELETE', `/api/units/${analysts}`, { confirmPeople: people })
      expect(deleted.statusCode, deleted.body).toBe(403)
      await grantPerson(testDb.db, ids().d1, { manage_units: true, see_all_tasks: true })
      expect((await company.call('d1', 'DELETE', `/api/units/${analysts}`, { confirmPeople: people })).statusCode).toBe(204)
      expect((await company.call('e1', 'GET', '/api/workspace')).json<{ me: UserDto }>().me.rights).toEqual([])
      await grantPerson(testDb.db, ids().d1, {})
    })
  })
})
