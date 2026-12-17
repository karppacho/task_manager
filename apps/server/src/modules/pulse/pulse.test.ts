import type { PulseDto, PulsePersonDto } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

// Who sees whose pulse on the test company, and one hand-counted person: e1 got a task on Mon 19 Oct 10:00,
// started it at 10:30 and completed it on Tue 20 Oct 15:00 (due Tue 20, no time: on time until Wed 09:00).
//   o ─ d1 ─ m1 ─ e1, e2, x (disabled)      d1 ─ l2
//     ─ d2 ─ m2 ─ e3, adm (administrator)
//     ─ z (no manager in the data)

const at = (date: string, time: string) => new Date(`${date}T${time}:00+03:00`)
const QUERY = '?period=week&at=2026-10-20'

describe.skipIf(!TEST_DATABASE_URL)('pulse API', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    const [task] = await testDb.db
      .insert(tasks)
      .values({
        title: 'Сверка',
        authorId: company.ids.m1,
        responsibleId: company.ids.e1,
        status: 'done',
        dueDate: '2026-10-20',
        createdAt: at('2026-10-19', '10:00'),
        startedAt: at('2026-10-19', '10:30'),
        completedAt: at('2026-10-20', '15:00'),
      })
      .returning()
    const event = (type: string, when: Date, actor: Person, payload: Record<string, unknown> = {}) => ({
      taskId: task!.id,
      type,
      actorId: company.ids[actor],
      payload,
      at: when,
    })
    await testDb.db.insert(taskEvents).values([
      event('task_created', at('2026-10-19', '10:00'), 'm1', { responsibleId: company.ids.e1 }),
      event('task_started', at('2026-10-19', '10:30'), 'e1'),
      event('task_completed', at('2026-10-20', '15:00'), 'e1'),
    ])
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  })

  const table = async (who: Person) => {
    const response = await company.call(who, 'GET', `/api/pulse${QUERY}`)
    expect(response.statusCode).toBe(200)
    const body = response.json<PulseDto>()
    return new Set(body.people.map((row) => row.userId))
  }
  const ids = (...who: Person[]) => new Set(who.map((login) => company.ids[login]))

  it('the table shows the viewer and everyone below them', async () => {
    expect(await table('e1')).toEqual(ids('e1'))
    expect(await table('m1')).toEqual(ids('m1', 'e1', 'e2'))
    expect(await table('d1')).toEqual(ids('d1', 'm1', 'e1', 'e2', 'l2'))
  })

  it('the owner and an administrator see everyone, a disabled person is left out', async () => {
    const everyone = ids('o', 'd1', 'd2', 'z', 'm1', 'l2', 'e1', 'e2', 'm2', 'e3', 'adm')
    expect(await table('o')).toEqual(everyone)
    expect(await table('adm')).toEqual(everyone)
  })

  it('a person: the manager sees the employee, the employee does not see the manager, a colleague sees nobody', async () => {
    const one = (who: Person, target: Person) => company.call(who, 'GET', `/api/pulse/${company.ids[target]}${QUERY}`)
    expect((await one('m1', 'e1')).statusCode).toBe(200)
    expect((await one('e1', 'e1')).statusCode).toBe(200)
    expect((await one('o', 'e1')).statusCode).toBe(200)
    expect((await one('adm', 'e1')).statusCode).toBe(200)
    expect((await one('e1', 'm1')).statusCode).toBe(404)
    expect((await one('e2', 'e1')).statusCode).toBe(404)
    expect((await one('m2', 'e1')).statusCode).toBe(404)
    expect((await company.call('o', 'GET', '/api/pulse/not-a-user' + QUERY)).statusCode).toBe(404)
  })

  it('right 7 shows everyone’s pulse; given by the department, taken back by the person’s «нет» or the right’s removal, at the next request', async () => {
    const everyone = ids('o', 'd1', 'd2', 'z', 'm1', 'l2', 'e1', 'e2', 'm2', 'e3', 'adm')
    const one = (target: Person) => company.call('e2', 'GET', `/api/pulse/${company.ids[target]}${QUERY}`)
    expect(await table('e2')).toEqual(ids('e2'))
    expect((await one('e1')).statusCode).toBe(404)

    await grantPerson(testDb.db, company.ids.e2, { see_pulse: true })
    expect(await table('e2')).toEqual(everyone)
    expect((await one('e1')).statusCode).toBe(200)
    expect((await one('o')).statusCode).toBe(200)

    // The department grants it; the person’s own «нет» wins; removing the right takes it back.
    const unit = await makeUnit(testDb.db, 'Аналитика')
    await place(testDb.db, company.ids.e2, { unitId: unit })
    await grantUnit(testDb.db, unit, ['see_pulse'])
    await grantPerson(testDb.db, company.ids.e2, {})
    expect(await table('e2')).toEqual(everyone)
    await grantPerson(testDb.db, company.ids.e2, { see_pulse: false })
    expect(await table('e2')).toEqual(ids('e2'))
    expect((await one('e1')).statusCode).toBe(404)
    await grantPerson(testDb.db, company.ids.e2, {})
    await grantUnit(testDb.db, unit, [])
    expect(await table('e2')).toEqual(ids('e2'))

    // Other rights show nothing of the pulse: the HR clerk of the PM’s example (1–3) does not see it either.
    await grantPerson(testDb.db, company.ids.e2, { invite: true, set_structure: true, edit_profile: true, see_all_tasks: true })
    expect(await table('e2')).toEqual(ids('e2'))
    await grantPerson(testDb.db, company.ids.e2, {})
  })

  it('counts the hand-made task: done in time, reacted in 30 minutes', async () => {
    const response = await company.call('m1', 'GET', `/api/pulse/${company.ids.e1}${QUERY}`)
    const { person, from, to } = response.json<PulsePersonDto>()
    expect([from, to]).toEqual(['2026-10-19', '2026-10-23'])
    expect(person.period).toMatchObject({ done: 1, doneOnTime: 1, avgCompletionMinutes: 29 * 60, avgReactionMinutes: 30, reactions: 1 })
    expect(person.weeks).toHaveLength(8)
    expect(person.weeks[7]).toMatchObject({ from: '2026-10-19', done: 1 })
  })

  it('needs a session and a valid query', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/pulse' })).statusCode).toBe(401)
    expect((await company.call('o', 'GET', '/api/pulse?period=year')).statusCode).toBe(400)
  })
})
