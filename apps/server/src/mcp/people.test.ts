import { buildOrg, canAssign, type Actor } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { offices, units, users } from '../db/schema'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp, type ToolResult } from './test-helpers'

// Dropping the test database (useMcp's afterAll) takes longer than the default 10 s when several suites run at once.
vi.setConfig({ hookTimeout: 60_000 })

/** The people tools of stage 5.1 (M1): get_person and list_people. */
describe.skipIf(!TEST_DATABASE_URL)('people for the assistant', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const id = (who: Person) => mcp.company.ids[who]
  const db = () => mcp.testDb.db

  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  type Listed = { id: string; name: string; job_title: string; manager: string | null; unit: string | null; can_assign: boolean }
  const listed = async (who: Person, args: Record<string, unknown> = {}) => ok(await tool(who, 'list_people', args)).people as Listed[]
  const names = (people: Listed[]) => people.map((person) => person.name)

  /** Who `who` may give tasks to, by the shared rule itself. */
  async function assignableBy(who: Person): Promise<string[]> {
    const everyone = await db().select().from(users)
    const org = buildOrg(everyone.map((user) => ({ id: user.id, role: user.role, managerId: user.managerId, disabled: user.disabledAt !== null })))
    const me = everyone.find((user) => user.id === id(who))!
    const actor: Actor = { id: me.id, role: me.role, isAdmin: me.isAdmin }
    return everyone
      .filter((user) => user.disabledAt === null && canAssign(actor, user.id, org))
      .map((user) => `${user.firstName} ${user.lastName}`)
      .sort((a, b) => a.localeCompare(b, 'ru'))
  }

  /** E1 works in «Дизайн» (the unit of the starter list). */
  async function putE1InDesign() {
    const [design] = await db().select({ id: units.id }).from(units).where(eq(units.name, 'Дизайн'))
    await db().update(users).set({ unitId: design!.id }).where(eq(users.id, id('e1')))
  }

  describe('list_people', () => {
    it('lists the active employees with their manager and unit, in name order, and hides the disabled', async () => {
      await putE1InDesign()

      const result = await tool('e1', 'list_people')
      const people = ok(result).people as Listed[]
      expect(ok(result).total).toBe(people.length)
      expect(people).toHaveLength(11)
      expect(names(people)).not.toContain('X Тестов')
      expect(names(people)).toEqual([...names(people)].sort((a, b) => a.localeCompare(b, 'ru')))
      const e1 = people.find((person) => person.id === id('e1'))!
      expect(e1).toEqual({ id: id('e1'), name: 'E1 Тестов', login: 'e1', role: 'member', is_admin: false, disabled: false, sign_in_set: false, status: 'invited', last_login_at: null,
        job_title: 'Роль e1', manager: 'M1 Тестов', unit: 'Дизайн', office: null, can_assign: true, division_scope: 'unspecified', divisions: [], headed_units: [] })
      // The owner has nobody above; a person without a manager in the data counts as the owner's report.
      expect(people.find((person) => person.id === id('o'))).toMatchObject({ manager: null, can_assign: false })
      expect(people.find((person) => person.id === id('z'))).toMatchObject({ manager: 'O Тестов' })
      expect(text(result)).toContain('Сотрудников: 11')
      expect(text(result)).toContain(`E1 Тестов — Роль e1, Дизайн; руководитель M1 Тестов (id ${id('e1')})`)
    })

    it('with can_assign keeps exactly the people the shared rule lets this person give tasks to', async () => {
      for (const who of ['o', 'd1', 'm1', 'l2', 'e1', 'adm'] as const) {
        const expected = await assignableBy(who)
        const found = await listed(who, { can_assign: true })
        expect(names(found).sort((a, b) => a.localeCompare(b, 'ru')), who).toEqual(expected)
        expect(found.every((person) => person.can_assign), who).toBe(true)
        // Without the filter the flag tells the same.
        const all = await listed(who)
        expect(names(all.filter((person) => person.can_assign)).sort((a, b) => a.localeCompare(b, 'ru')), who).toEqual(expected)
      }
      // A rank-and-file member cannot assign upwards; the owner only is assigned by the owner.
      expect(names(await listed('e1', { can_assign: true }))).toEqual(['ADM Тестов', 'E1 Тестов', 'E2 Тестов', 'E3 Тестов'])
      expect(names(await listed('m1', { can_assign: true }))).not.toContain('O Тестов')
      expect(names(await listed('d1', { can_assign: true }))).not.toContain('O Тестов')
      expect(names(await listed('o', { can_assign: true }))).toContain('O Тестов')
      expect((await listed('e1', { can_assign: false })).length).toBe(11)
    })

    it('finds people by the words of the name or the login, ё = е, and says when nobody fits', async () => {
      expect(names(await listed('e1', { query: 'e2' }))).toEqual(['E2 Тестов'])
      expect(names(await listed('e1', { query: 'E2 ТЕСТОВ' }))).toEqual(['E2 Тестов'])
      expect(names(await listed('e1', { query: 'тестов' }))).toHaveLength(11)
      expect(names(await listed('e1', { query: 'тестов', can_assign: true }))).toEqual(['ADM Тестов', 'E1 Тестов', 'E2 Тестов', 'E3 Тестов'])
      const none = await tool('e1', 'list_people', { query: 'Иванов' })
      expect(text(none)).toBe('Таких сотрудников нет.')
      expect(ok(none)).toEqual({ people: [], total: 0 })
    })

    it('shares what the directory shares and no more', async () => {
      const [person] = await listed('e1', { query: 'e2' })
      expect(Object.keys(person!).sort()).toEqual(['can_assign', 'disabled', 'division_scope', 'divisions', 'headed_units', 'id', 'is_admin', 'job_title', 'last_login_at', 'login', 'manager', 'name', 'office', 'role', 'sign_in_set', 'status', 'unit'])
    })

    it('names the office of a person, in the text as well, and nothing when there is none', async () => {
      const [office] = await db().insert(offices).values({ name: 'Офис А' }).returning({ id: offices.id })
      await db().update(users).set({ officeId: office!.id }).where(eq(users.id, id('e2')))
      const result = await tool('e1', 'list_people', { query: 'e2' })
      expect(ok(result).people[0]).toMatchObject({ name: 'E2 Тестов', office: 'Офис А' })
      expect(text(result)).toContain(', офис Офис А')
      expect(text(await tool('e1', 'list_people', { query: 'e3' }))).not.toContain('офис')
      const card = await tool('e1', 'get_person', { person: 'e2' })
      expect(ok(card).person.office).toBe('Офис А')
      expect(text(card)).toContain('офис «Офис А»')
      expect(ok(await tool('e1', 'get_person', { person: 'e3' })).person.office).toBeNull()
      expect(text(await tool('e1', 'get_person', { person: 'e3' }))).not.toContain('офис')
      await db().update(users).set({ officeId: null }).where(eq(users.id, id('e2')))
    })
  })

  describe('get_person', () => {
    it('finds a person by «я», a name, a login, an id from the candidates', async () => {
      await putE1InDesign()
      const me = ok(await tool('e1', 'get_person', { person: 'я' })).person
      expect(me).toMatchObject({ id: id('e1'), name: 'E1 Тестов', login: 'e1', role: 'member', is_admin: false, job_title: 'Роль e1', unit: 'Дизайн', manager: 'M1 Тестов', can_assign: true })
      expect(ok(await tool('e1', 'get_person', { person: 'мне' })).person.id).toBe(id('e1'))
      expect(ok(await tool('e1', 'get_person', { person: 'M1 Тестов' })).person.id).toBe(id('m1'))
      expect(ok(await tool('e1', 'get_person', { person: 'm1' })).person.id).toBe(id('m1'))
      expect(ok(await tool('e1', 'get_person', { person: id('e2') })).person.name).toBe('E2 Тестов')
    })

    it('says whether tasks may be given to the person', async () => {
      const upwards = ok(await tool('e1', 'get_person', { person: 'm1' }))
      expect(upwards.person.can_assign).toBe(false)
      expect(text(await tool('e1', 'get_person', { person: 'm1' }))).toContain('Ставить задачи этому сотруднику вам нельзя')
      const owner = ok(await tool('e1', 'get_person', { person: 'o' })).person
      expect(owner).toMatchObject({ role: 'owner', is_admin: true, manager: null, can_assign: false })
      expect(ok(await tool('m1', 'get_person', { person: 'e1' })).person.can_assign).toBe(true)
      expect(ok(await tool('o', 'get_person', { person: 'e1' })).person.can_assign).toBe(true)
      expect(ok(await tool('o', 'get_person', { person: 'я' })).person.can_assign).toBe(true)
    })

    it('gives the contacts, the last sign-in and the work schedule', async () => {
      await db()
        .update(users)
        .set({
          phone: '+7 900 000-00-00',
          email: 'e2@example.test',
          lastLoginAt: new Date('2026-10-26T09:30:00Z'),
          workSchedule: { days: [1, 2, 3, 4, 6], from: '09:00', to: '18:00', format: 'hybrid' },
        })
        .where(eq(users.id, id('e2')))
      const result = await tool('e1', 'get_person', { person: 'e2' })
      expect(ok(result).person).toMatchObject({
        email: 'e2@example.test',
        phone: '+7 900 000-00-00',
        last_login_at: '2026-10-26T09:30:00.000Z',
        work_schedule: { days: ['пн', 'вт', 'ср', 'чт', 'сб'], from: '09:00', to: '18:00', format: 'гибрид' },
      })
      expect(text(result)).toContain('Почта: e2@example.test; телефон: +7 900 000-00-00.')
      expect(text(result)).toContain('Последний вход: 2026-10-26 12:30 по Москве.')
      expect(text(result)).toContain('График: пн, вт, ср, чт, сб, 09:00–18:00, гибрид.')
      // Nothing filled in: said so, not invented.
      const empty = await tool('e1', 'get_person', { person: 'e3' })
      expect(ok(empty).person).toMatchObject({ email: null, phone: null, last_login_at: null, work_schedule: null })
      expect(text(empty)).toContain('График не заполнен.')
    })

    it('shows the birthday only to those the app shows it to: the person, those above, administrators', async () => {
      await db().update(users).set({ birthDate: '1990-03-14' }).where(eq(users.id, id('e1')))
      for (const who of ['e1', 'm1', 'd1', 'o', 'adm'] as const) {
        const result = await tool(who, 'get_person', { person: 'e1' })
        expect(ok(result).person.birth_date, who).toBe('1990-03-14')
        expect(text(result), who).toContain('День рождения: 1990-03-14.')
      }
      for (const who of ['e2', 'l2', 'd2', 'm2', 'e3'] as const) {
        const result = await tool(who, 'get_person', { person: 'e1' })
        expect(ok(result).person.birth_date, who).toBeNull()
        expect(text(result), who).not.toContain('День рождения')
        expect(JSON.stringify(result.structuredContent), who).not.toContain('1990-03-14')
      }
      // Nobody else's birthday is widened by the card of someone else.
      expect(ok(await tool('e1', 'get_person', { person: 'e2' })).person.birth_date).toBeNull()
    })

    it('answers an unknown or ambiguous name with a few choices, and never shows a disabled person', async () => {
      const unknown = await tool('e1', 'get_person', { person: 'Зорро' })
      expect(unknown.structuredContent).toMatchObject({ code: 'unknown_person', category: 'validation', field: 'person', candidates: [] })
      const ambiguous = await tool('e1', 'get_person', { person: 'Тестов' })
      expect(ambiguous.structuredContent).toMatchObject({ code: 'ambiguous_person', category: 'validation', field: 'person' })
      const candidates = ambiguous.structuredContent!.candidates as { id: string; name: string; job_title: string }[]
      expect(candidates.length).toBeGreaterThan(1)
      expect(candidates.length).toBeLessThanOrEqual(5)
      // The id of a candidate picks exactly that person.
      expect(ok(await tool('e1', 'get_person', { person: candidates[0]!.id })).person.id).toBe(candidates[0]!.id)
      // The disabled «X» is not there for the assistant.
      expect((await tool('e1', 'get_person', { person: 'x' })).structuredContent).toMatchObject({ code: 'unknown_person' })
      expect((await tool('o', 'get_person', { person: id('x') })).structuredContent).toMatchObject({ code: 'unknown_person' })
    })

    it('hands out the card fields and nothing about the account', async () => {
      const result = await tool('m1', 'get_person', { person: 'e1' })
      expect(Object.keys(ok(result).person).sort()).toEqual([
        'birth_date',
        'can_assign',
        'disabled',
        'division_scope',
        'divisions',
        'email',
        'headed_units',
        'id',
        'is_admin',
        'job_title',
        'last_login_at',
        'login',
        'manager',
        'name',
        'office',
        'phone',
        'role',
        'sign_in_set',
        'status',
        'unit',
        'work_schedule',
      ])
      expect(JSON.stringify(result.structuredContent)).not.toMatch(/password|totp|avatar|session|token/i)
    })
  })

  describe('the published tools', () => {
    it('are read-only with strict output schemas and Russian descriptions', async () => {
      const published = await mcp.tools()
      for (const name of ['get_person', 'list_people']) {
        const entry = published.find((item) => item.name === name)!
        expect(entry, name).toBeDefined()
        expect(entry.annotations, name).toMatchObject({ readOnlyHint: true, openWorldHint: false })
        const output = entry.outputSchema as { additionalProperties: boolean; required?: string[] }
        expect(output.additionalProperties, name).toBe(false)
        expect(output.required ?? [], name).toEqual([])
        expect(entry.description, name).toMatch(/[а-яё]/i)
      }
      const person = (published.find((item) => item.name === 'get_person')!.outputSchema as { properties: Record<string, any> }).properties.person
      expect(person.additionalProperties).toBe(false)
      expect(person.properties.work_schedule.anyOf[0].additionalProperties).toBe(false)
      expect(published.find((item) => item.name === 'list_people')!.description).toMatch(/can_assign/)
    })
  })
})
