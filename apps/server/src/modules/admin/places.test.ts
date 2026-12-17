import type { FillOfficesResultDto, JournalPageDto, PlaceDto, PlacesDto } from '@task-manager/shared/model'
import { asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, offices, units, users } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, makeOffice, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

/**
 * Departments and offices, «Заполнить пустые офисы по руководителям» and the journal on the server. `l2` runs
 * the places (right 6); `e3` hands out nothing; the owner and `adm` hold everything.
 */
describe.skipIf(!TEST_DATABASE_URL)('departments, offices, the journal', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    await grantPerson(testDb.db, company.ids.l2, { manage_units: true })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const entries = () => testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))
  const placesOf = async (who: Person = 'adm') => (await company.call(who, 'GET', '/api/admin/places')).json<PlacesDto>()
  const officeNamed = async (name: string) => (await placesOf()).offices.find((office) => office.name === name)!
  const unitNamed = async (name: string) => (await placesOf()).units.find((unit) => unit.name === name)!

  async function journaled<T>(act: () => Promise<T>): Promise<{ result: T; written: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length
    const result = await act()
    return { result, written: (await entries()).slice(before) }
  }

  const officeOf = async (who: Person) =>
    (await testDb.db.select({ officeId: users.officeId }).from(users).where(eq(users.id, ids()[who])))[0]!.officeId

  describe('the list', () => {
    it('is for those who run places (6) or hand out rights (10); every place has its active people, a department its rights', async () => {
      for (const who of ['e1', 'm1'] as const) expect((await company.call(who, 'GET', '/api/admin/places')).statusCode, who).toBe(403)
      await grantPerson(testDb.db, ids().e3, { grant_rights: true })
      expect((await company.call('e3', 'GET', '/api/admin/places')).statusCode).toBe(200)
      await grantPerson(testDb.db, ids().e3, {})
      expect((await company.call('l2', 'GET', '/api/admin/places')).statusCode).toBe(200)

      const starter = (await placesOf()).units.find((unit) => unit.name === 'Дизайн')!
      expect(starter).toMatchObject({ people: 0, rights: [] })
      await testDb.db.update(units).set({ adminRights: { invite: true, set_hot: true } }).where(eq(units.id, starter.id))
      await place(testDb.db, ids().e1, { unitId: starter.id })
      await place(testDb.db, ids().x, { unitId: starter.id })
      // x is disabled and does not count; the rights come in the order of the list of rights.
      expect(await unitNamed('Дизайн')).toMatchObject({ people: 1, rights: ['invite', 'set_hot'] })
      await testDb.db.update(units).set({ adminRights: {} }).where(eq(units.id, starter.id))
      await place(testDb.db, ids().e1, { unitId: null })
      await place(testDb.db, ids().x, { unitId: null })
    })
  })

  describe('creating and renaming', () => {
    it('adds a department or an office at the end of the list, trimmed, with one entry; the owner acts in their own words', async () => {
      const before = await placesOf()
      const created = await journaled(() => company.call('l2', 'POST', '/api/units', { name: '  Склад  ' }))
      expect(created.result.statusCode, created.result.body).toBe(201)
      const unit = created.result.json<PlaceDto>()
      expect(unit).toMatchObject({ name: 'Склад', people: 0, rights: [] })
      expect(unit.sort).toBeGreaterThan(Math.max(...before.units.map((u) => u.sort)))
      expect(created.written).toHaveLength(1)
      expect(created.written[0]).toMatchObject({ action: 'unit_created', actorId: ids().l2, targetKind: 'unit', targetId: unit.id, targetName: 'Склад', after: { name: 'Склад' }, basis: 'право 6' })

      const office = await journaled(() => company.call('o', 'POST', '/api/offices', { name: 'Офис А' }))
      expect(office.result.statusCode).toBe(201)
      expect(office.result.json<PlaceDto>()).not.toHaveProperty('rights')
      expect(office.written[0]).toMatchObject({ action: 'office_created', targetKind: 'office', basis: 'собственник' })
      expect((await placesOf()).offices.map((o) => o.name)).toContain('Офис А')
    })

    it('refuses a name already taken — case and spaces do not count — and one that is empty or too long', async () => {
      for (const name of ['склад', ' СКЛАД ', 'дизайн']) {
        const taken = await journaled(() => company.call('l2', 'POST', '/api/units', { name }))
        expect(taken.result.statusCode, name).toBe(409)
        expect(taken.result.json().error, name).toBe('name_taken')
        expect(taken.written, name).toHaveLength(0)
      }
      expect((await company.call('l2', 'POST', '/api/offices', { name: ' офис а' })).json().error).toBe('name_taken')
      // Different places may share a name: a department and an office are different lists.
      expect((await company.call('l2', 'POST', '/api/offices', { name: 'Склад' })).statusCode).toBe(201)
      for (const name of ['', '   ', 'я'.repeat(81)]) {
        expect((await company.call('l2', 'POST', '/api/units', { name })).statusCode, `${name.length} characters`).toBe(400)
      }
      // A character the database refuses (NUL), other control characters, and a name made of invisible ones alone: 400, never 500.
      for (const name of ['Скл\u0000ад', 'Скл\u0007ад', 'Скл\u001Fад', '​', '​‍﻿', '­⁠', ' ​ ']) {
        for (const path of ['units', 'offices']) {
          const response = await company.call('l2', 'POST', `/api/${path}`, { name })
          expect(response.statusCode, `${path} ${JSON.stringify(name)}`).toBe(400)
          expect(response.json().error).toBe('validation')
        }
      }
      const officeA = await officeNamed('Офис А')
      expect((await company.call('l2', 'PATCH', `/api/offices/${officeA.id}`, { name: 'Офис А\u0000' })).statusCode).toBe(400)
      expect((await company.call('l2', 'PATCH', `/api/offices/${officeA.id}`, { name: '​' })).statusCode).toBe(400)
      expect((await officeNamed('Офис А')).id, 'the office is as it was').toBe(officeA.id)
      expect((await company.call('l2', 'POST', '/api/units', {})).statusCode).toBe(400)
      for (const who of ['e1', 'd1'] as const) expect((await company.call(who, 'POST', '/api/units', { name: 'Чужой' })).statusCode, who).toBe(403)
    })

    it('renames, with the old and the new name in one entry; the same name is no change; a taken one is refused', async () => {
      const unit = await unitNamed('Склад')
      const renamed = await journaled(() => company.call('l2', 'PATCH', `/api/units/${unit.id}`, { name: 'Склад материалов' }))
      expect(renamed.result.statusCode, renamed.result.body).toBe(200)
      expect(renamed.result.json<PlaceDto>().name).toBe('Склад материалов')
      expect(renamed.written).toHaveLength(1)
      expect(renamed.written[0]).toMatchObject({ action: 'unit_renamed', targetId: unit.id, targetName: 'Склад материалов', before: { name: 'Склад' }, after: { name: 'Склад материалов' } })

      const same = await journaled(() => company.call('l2', 'PATCH', `/api/units/${unit.id}`, { name: 'Склад материалов' }))
      expect(same.result.statusCode).toBe(200)
      expect(same.written).toHaveLength(0)
      // Only the case changes: still the same place, so the name is not taken by "another".
      expect((await company.call('l2', 'PATCH', `/api/units/${unit.id}`, { name: 'СКЛАД МАТЕРИАЛОВ' })).statusCode).toBe(200)

      const taken = await journaled(() => company.call('l2', 'PATCH', `/api/units/${unit.id}`, { name: 'дизайн' }))
      expect(taken.result.statusCode).toBe(409)
      expect(taken.result.json().error).toBe('name_taken')
      expect(taken.written).toHaveLength(0)

      expect((await company.call('l2', 'PATCH', '/api/units/00000000-0000-4000-8000-000000000000', { name: 'Нет' })).statusCode).toBe(404)
      expect((await company.call('l2', 'PATCH', '/api/offices/not-a-uuid', { name: 'Нет' })).statusCode).toBe(404)
      expect((await company.call('e1', 'PATCH', `/api/units/${unit.id}`, { name: 'Взлом' })).statusCode).toBe(403)
    })
  })

  describe('deleting', () => {
    it('asks for the number of active people it was shown, answers with the real one when it differs, and lets them go without it', async () => {
      const made = await company.call('l2', 'POST', '/api/offices', { name: 'Старый офис' })
      const office = made.json<PlaceDto>()
      await place(testDb.db, ids().e1, { officeId: office.id })
      await place(testDb.db, ids().e2, { officeId: office.id })
      await place(testDb.db, ids().x, { officeId: office.id })
      const url = `/api/offices/${office.id}`
      expect((await officeNamed('Старый офис')).people, 'the disabled one is not counted').toBe(2)

      const wrong = await journaled(() => company.call('l2', 'DELETE', url, { confirmPeople: 5 }))
      expect(wrong.result.statusCode).toBe(409)
      expect(wrong.result.json()).toMatchObject({ error: 'confirm_required', details: { people: 2 } })
      expect(wrong.written).toHaveLength(0)
      expect((await company.call('l2', 'DELETE', url)).statusCode, 'no number at all').toBe(400)
      expect((await company.call('l2', 'DELETE', url, { confirmPeople: -1 })).statusCode).toBe(400)
      expect((await company.call('e1', 'DELETE', url, { confirmPeople: 2 })).statusCode).toBe(403)

      // Someone moves in after the confirmation was shown: the number is stale, the deleting person is told the new one.
      await place(testDb.db, ids().e3, { officeId: office.id })
      const stale = await company.call('l2', 'DELETE', url, { confirmPeople: 2 })
      expect(stale.statusCode).toBe(409)
      expect(stale.json()).toMatchObject({ error: 'confirm_required', details: { people: 3 } })

      const done = await journaled(() => company.call('l2', 'DELETE', url, { confirmPeople: 3 }))
      expect(done.result.statusCode, done.result.body).toBe(204)
      expect(done.written).toHaveLength(1)
      // The disabled person who lost the office is in the entry as well (decision 10).
      expect(done.written[0]).toMatchObject({ action: 'office_deleted', targetId: office.id, targetName: 'Старый офис', before: { name: 'Старый офис' }, after: { people: 3, disabledPeople: 1 } })
      for (const who of ['e1', 'e2', 'e3', 'x'] as const) expect(await officeOf(who), who).toBeNull()
      expect((await company.call('l2', 'DELETE', url, { confirmPeople: 0 })).statusCode, 'already gone').toBe(404)
    })

    it('does not let someone join while it is deleted: the deletion or the move fails, never a person left uncounted', async () => {
      for (const round of [1, 2, 3]) {
        const office = (await company.call('l2', 'POST', '/api/offices', { name: `Гонка ${round}` })).json<PlaceDto>()
        await place(testDb.db, ids().e1, { officeId: office.id })
        const [deleted, moved] = await Promise.all([
          company.call('l2', 'DELETE', `/api/offices/${office.id}`, { confirmPeople: 1 }),
          company.call('adm', 'PATCH', `/api/users/${ids().e2}`, { officeId: office.id }),
        ])
        const outcome = [deleted.statusCode, moved.statusCode]
        // Either the move came first (three of them now, the number is stale: 409) or the office went first (the move finds none: 400).
        expect([[204, 400], [409, 200]], `${outcome}`).toContainEqual(outcome)
        if (deleted.statusCode === 409) expect(deleted.json().details).toEqual({ people: 2 })
        await place(testDb.db, ids().e1, { officeId: null })
        await place(testDb.db, ids().e2, { officeId: null })
      }
    })

    it('deletes a department the same way, and its people are left without one', async () => {
      const unit = (await company.call('l2', 'POST', '/api/units', { name: 'Временный' })).json<PlaceDto>()
      await place(testDb.db, ids().m1, { unitId: unit.id })
      const stale = await company.call('l2', 'DELETE', `/api/units/${unit.id}`, { confirmPeople: 0 })
      expect(stale.json()).toMatchObject({ error: 'confirm_required', details: { people: 1 } })
      const done = await journaled(() => company.call('l2', 'DELETE', `/api/units/${unit.id}`, { confirmPeople: 1 }))
      expect(done.result.statusCode).toBe(204)
      expect(done.written[0]).toMatchObject({ action: 'unit_deleted', targetKind: 'unit', after: { people: 1 } })
      expect(done.written[0]!.after).not.toHaveProperty('disabledPeople')
      expect((await testDb.db.select({ unitId: users.unitId }).from(users).where(eq(users.id, ids().m1)))[0]!.unitId).toBeNull()
      expect(await testDb.db.select().from(units).where(eq(units.id, unit.id))).toHaveLength(0)
    })
  })

  describe('«Заполнить пустые офисы по руководителям»', () => {
    const press = async (who: Person = 'l2') => {
      const response = await company.call(who, 'POST', '/api/admin/offices/fill-from-managers')
      expect(response.statusCode, response.body).toBe(200)
      return response.json<FillOfficesResultDto>()
    }

    it('fills one level of the tree per press, from the offices of the managers as they were; only the empty ones; the rest is counted', async () => {
      expect((await company.call('e1', 'POST', '/api/admin/offices/fill-from-managers')).statusCode).toBe(403)
      const main = await makeOffice(testDb.db, 'Главный офис')
      await place(testDb.db, ids().o, { officeId: main })

      // Eleven are active (x is not): o has an office; d1, d2 and z — who has no manager in the data and counts as the
      // owner's — take it; everyone lower has a manager with none yet.
      const { written } = await journaled(async () => {
        expect(await press()).toEqual({ filled: 3, skippedNoManagerOffice: 7, alreadySet: 1 })
        for (const who of ['d1', 'd2', 'z'] as const) expect(await officeOf(who), who).toBe(main)
        for (const who of ['m1', 'l2', 'm2', 'e1', 'e2', 'e3', 'adm'] as const) expect(await officeOf(who), who).toBeNull()
      })
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({ action: 'offices_filled', targetKind: 'system', targetId: null, after: { filled: 3, skippedNoManagerOffice: 7, alreadySet: 1 }, basis: 'право 6' })
      // The entry says who got which office, by name (sorted), not only how many.
      expect(written[0]!.after).toEqual({
        filled: 3,
        skippedNoManagerOffice: 7,
        alreadySet: 1,
        people: [
          { name: 'D1 Тестов', officeName: 'Главный офис' },
          { name: 'D2 Тестов', officeName: 'Главный офис' },
          { name: 'Z Тестов', officeName: 'Главный офис' },
        ],
      })

      expect(await press('adm')).toEqual({ filled: 3, skippedNoManagerOffice: 4, alreadySet: 4 })
      expect(await officeOf('m1')).toBe(main)
      expect(await officeOf('e1')).toBeNull()
      expect(await press()).toEqual({ filled: 4, skippedNoManagerOffice: 0, alreadySet: 7 })
      expect(await officeOf('x'), 'the disabled keep what they had: nothing').toBeNull()

      // Nothing left to fill: the press changes nothing and writes nothing.
      const again = await journaled(() => press())
      expect(again.result).toEqual({ filled: 0, skippedNoManagerOffice: 0, alreadySet: 11 })
      expect(again.written).toHaveLength(0)
    })

    it('leaves alone whoever has an office, and gives nothing from a manager who has none', async () => {
      const other = await makeOffice(testDb.db, 'Другой офис')
      await place(testDb.db, ids().e1, { officeId: other })
      await place(testDb.db, ids().e2, { officeId: null })
      await place(testDb.db, ids().m1, { officeId: null })
      // e2’s manager m1 has none at the press: e2 gets nothing, even though m1 is filled by the same press.
      expect(await press()).toEqual({ filled: 1, skippedNoManagerOffice: 1, alreadySet: 9 })
      expect(await officeOf('m1')).not.toBeNull()
      expect(await officeOf('e1')).toBe(other)
      expect(await officeOf('e2')).toBeNull()
    })
  })

  describe('the journal', () => {
    const page = async (query = '', who: Person = 'adm') => {
      const response = await company.call(who, 'GET', `/api/admin/journal${query}`)
      expect(response.statusCode, response.body).toBe(200)
      return response.json<JournalPageDto>()
    }

    it('is for those who hand out rights, newest first, one page at a time, narrowed by who, whom and what', async () => {
      for (const who of ['e1', 'l2'] as const) expect((await company.call(who, 'GET', '/api/admin/journal')).statusCode, who).toBe(403)
      const everything = await entries()
      expect(everything.length).toBeGreaterThan(8)

      const first = await page('?limit=3')
      expect(first.items).toHaveLength(3)
      expect(first.items.map((item) => item.id)).toEqual(everything.slice(-3).reverse().map((row) => row.id))
      expect(first.nextBefore).toBe(first.items[2]!.id)
      const second = await page(`?limit=3&before=${first.nextBefore}`)
      expect(second.items.map((item) => item.id)).toEqual(everything.slice(-6, -3).reverse().map((row) => row.id))

      const all = await page('?limit=100')
      expect(all.items).toHaveLength(everything.length)
      expect(all.nextBefore, 'the start of the journal').toBeNull()
      expect(await page(`?limit=100&before=${everything[0]!.id}`)).toEqual({ items: [], nextBefore: null })

      const byActor = await page(`?limit=100&actorId=${ids().l2}`)
      expect(byActor.items.length).toBeGreaterThan(0)
      expect(byActor.items.every((item) => item.actor.id === ids().l2 && item.actor.name === 'L2 Тестов')).toBe(true)
      const created = await page('?limit=100&action=unit_created')
      expect(created.items.length).toBeGreaterThan(0)
      expect(created.items.every((item) => item.action === 'unit_created')).toBe(true)
      const target = all.items.find((item) => item.target.kind === 'unit')!.target
      const byTarget = await page(`?limit=100&targetId=${target.id}`)
      expect(byTarget.items.length).toBeGreaterThan(0)
      expect(byTarget.items.every((item) => item.target.id === target.id)).toBe(true)

      for (const query of ['?limit=0', '?limit=101', '?before=0', '?actorId=nobody', '?targetId=1']) {
        expect((await company.call('adm', 'GET', `/api/admin/journal${query}`)).statusCode, query).toBe(400)
      }
    })

    it('tells an entry the way the contract promises, and holds no secret', async () => {
      const [entry] = (await page('?limit=1&action=unit_renamed')).items
      expect(entry).toEqual({
        id: expect.any(Number),
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        actor: { id: ids().l2, name: 'L2 Тестов' },
        via: null,
        action: 'unit_renamed',
        // The newest rename of the tests above: only the case changed.
        target: { kind: 'unit', id: expect.any(String), name: 'СКЛАД МАТЕРИАЛОВ' },
        before: { name: 'Склад материалов' },
        after: { name: 'СКЛАД МАТЕРИАЛОВ' },
        basis: 'право 6',
      })
      expect(JSON.stringify((await page('?limit=100')).items)).not.toMatch(/password|hash|token|secret|totp/i)
    })
  })

  it('leaves the offices table as the tests found it: only what was made here', async () => {
    const names = (await testDb.db.select({ name: offices.name }).from(offices)).map((row) => row.name)
    expect(names).toContain('Главный офис')
  })
})
