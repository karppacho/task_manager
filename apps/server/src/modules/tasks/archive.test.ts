import type { Task, TaskArchivePage, TasksResponse } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

/**
 * Tasks outside the window of the list («Долг» 16): POST /api/tasks/by-ids and GET /api/tasks/archive. Both answer only what the
 * viewer sees, a task always with its family; the archive pages done top-level tasks newest first, filtered as the board filters.
 */
describe.skipIf(!TEST_DATABASE_URL)('tasks by id and the archive', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const id = (who: Person) => company.ids[who]

  /** Made by the owner (who may give a task to anyone), then closed `daysAgo` days ago by SQL. */
  async function task(title: string, responsible: Person, extra: object = {}): Promise<Task> {
    const response = await company.call('o', 'POST', '/api/tasks', { title, responsibleId: id(responsible), dueDate: '2026-12-01', ...extra })
    expect(response.statusCode, response.body).toBe(201)
    return response.json() as Task
  }
  const close = (taskId: string, at: string) =>
    testDb.db.update(tasks).set({ status: 'done', completedAt: new Date(at) }).where(eq(tasks.id, taskId))
  const archive = async (who: Person, query = '') => {
    const response = await company.call(who, 'GET', `/api/tasks/archive${query ? `?${query}` : ''}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json() as TaskArchivePage
  }
  const titles = (page: { tasks: Task[] }) => page.tasks.map((t) => t.title)
  const byIds = async (who: Person, ids: string[]) => {
    const response = await company.call(who, 'POST', '/api/tasks/by-ids', { ids })
    expect(response.statusCode, response.body).toBe(200)
    return (response.json() as TasksResponse).tasks.map((t) => t.title).sort()
  }

  let oldReport: Task
  let oldSub: Task
  let septemberE3: Task
  let openE1: Task
  let twinA: Task
  let twinB: Task
  let salesId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    salesId = await makeUnit(testDb.db, 'Продажи')
    await place(testDb.db, id('e1'), { unitId: salesId })

    oldReport = await task('Отчёт по складу', 'e1', { description: 'Сверка за 50% месяца', priority: 'high' })
    oldSub = await task('Пересчитать полку', 'e2', { parentId: oldReport.id })
    septemberE3 = await task('Ремонт ворот', 'e3')
    openE1 = await task('Открытая задача', 'e1')
    twinA = await task('Близнец А', 'e1')
    twinB = await task('Близнец Б', 'e1')
    await close(oldSub.id, '2026-08-01T09:00:00Z')
    await close(oldReport.id, '2026-08-01T10:00:00Z')
    // 2026-09-30 21:30 UTC is already 1 October in Moscow.
    await close(septemberE3.id, '2026-09-30T21:30:00Z')
    // Two tasks completed at one instant (a parent and its subtasks, say): a page border between them loses neither.
    await close(twinA.id, '2026-07-01T12:00:00.123456Z')
    await close(twinB.id, '2026-07-01T12:00:00.123456Z')
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  it('gives done top-level tasks newest first, each with its subtasks, and no open one', async () => {
    const page = await archive('o')
    const tops = page.tasks.filter((t) => t.parentId === null).map((t) => t.title)
    expect(tops.slice(0, 2)).toEqual(['Ремонт ворот', 'Отчёт по складу'])
    // One instant: the id decides their order, whichever it is.
    expect(tops.slice(2).sort()).toEqual([twinA.title, twinB.title].sort())
    // The subtasks come after the tasks of the page.
    expect(titles(page).slice(tops.length)).toEqual(['Пересчитать полку'])
    expect(titles(page)).not.toContain(openE1.title)
    expect(page.next).toBeNull()
  })

  it('pages by the cursor without losing or repeating tasks completed at one instant', async () => {
    const seen: string[] = []
    let before: string | null = null
    for (let i = 0; i < 6; i += 1) {
      const page: TaskArchivePage = await archive('o', `limit=1${before ? `&before=${encodeURIComponent(before)}` : ''}`)
      seen.push(...page.tasks.filter((t) => t.parentId === null).map((t) => t.title))
      before = page.next
      if (before === null) break
    }
    expect(seen.slice(0, 2)).toEqual(['Ремонт ворот', 'Отчёт по складу'])
    expect(seen.slice(2).sort()).toEqual(['Близнец А', 'Близнец Б'])
    expect(before).toBeNull()
  })

  it('starts past the window at a bare instant (the workspace doneSince)', async () => {
    expect(titles(await archive('o', `before=${encodeURIComponent('2026-09-01T00:00:00.000Z')}`)).filter((t) => !t.startsWith('Близнец'))).toEqual([
      'Отчёт по складу',
      'Пересчитать полку',
    ])
  })

  it('refuses a cursor that is not one with 400, never a 500', async () => {
    const id = '00000000-0000-4000-8000-000000000001'
    // Date.parse takes «12» and «Nov 4 2026 …», Postgres does not: those reached the database and came back as 500 (review R1).
    const malformed = ['вчера', '2026-09-01T00:00:00Z|not-a-uuid', '2026-09-01|a|b', `12|${id}`, `2026|${id}`, `0|${id}`, `Nov 4 2026 10:00 GMT+0300|${id}`, '12', `2026-02-30T00:00:00Z|${id}`, `2026-13-01T00:00:00Z|${id}`]
    for (const before of malformed) {
      const response = await company.call('o', 'GET', `/api/tasks/archive?before=${encodeURIComponent(before)}`)
      expect(response.statusCode, before).toBe(400)
    }
  })

  it('filters as the board does: words in title, description or the responsible, ё = е, % as a plain character', async () => {
    expect(titles(await archive('o', `q=${encodeURIComponent('отчет')}`)).filter((t) => t !== 'Пересчитать полку')).toEqual(['Отчёт по складу'])
    expect(titles(await archive('o', `q=${encodeURIComponent('складу E1')}`))[0]).toBe('Отчёт по складу')
    expect(titles(await archive('o', `q=${encodeURIComponent('50%')}`))[0]).toBe('Отчёт по складу')
    expect(titles(await archive('o', `q=${encodeURIComponent('5%0')}`))).toEqual([])
    expect(titles(await archive('o', `q=${encodeURIComponent('склад ворот')}`))).toEqual([])
  })

  it('filters by the Moscow day of completion, the people, the department and the priority', async () => {
    expect(titles(await archive('o', 'from=2026-10-01&to=2026-10-01'))).toEqual(['Ремонт ворот'])
    expect(titles(await archive('o', 'to=2026-09-30')).filter((t) => t === 'Ремонт ворот')).toEqual([])
    expect(titles(await archive('o', `responsibleId=${id('e3')}`))).toEqual(['Ремонт ворот'])
    expect(titles(await archive('o', `authorId=${id('e3')}`))).toEqual([])
    expect(titles(await archive('o', `unitId=${salesId}`)).filter((t) => t.startsWith('Отчёт') || t.startsWith('Ремонт'))).toEqual(['Отчёт по складу'])
    expect(titles(await archive('o', 'priority=high')).filter((t) => t !== 'Пересчитать полку')).toEqual(['Отчёт по складу'])
  })

  it('shows each viewer only what they see: a stranger nothing, the team its own, right 5 everything', async () => {
    expect(titles(await archive('e3')).filter((t) => t !== 'Ремонт ворот')).toEqual([])
    expect(titles(await archive('e1'))).not.toContain('Ремонт ворот')
    expect(titles(await archive('m1'))).toContain('Отчёт по складу')
    expect(titles(await archive('m2'))).toEqual(['Ремонт ворот'])
    expect(titles(await archive('adm'))).toContain('Отчёт по складу')
    // e2 works only on the subtask: they see the parent, and the parent comes with its subtask.
    expect(titles(await archive('e2'))).toEqual(['Отчёт по складу', 'Пересчитать полку'])
  })

  it('gives tasks by id with their family, and nothing the viewer does not see', async () => {
    expect(await byIds('o', [oldSub.id])).toEqual(['Отчёт по складу', 'Пересчитать полку'])
    expect(await byIds('o', [oldReport.id, septemberE3.id])).toEqual(['Отчёт по складу', 'Пересчитать полку', 'Ремонт ворот'])
    expect(await byIds('e3', [oldReport.id, oldSub.id, septemberE3.id])).toEqual(['Ремонт ворот'])
    expect(await byIds('e2', [oldReport.id])).toEqual(['Отчёт по складу', 'Пересчитать полку'])
    // A well-formed id of nothing is just not found.
    expect(await byIds('o', ['00000000-0000-4000-8000-000000000000'])).toEqual([])
    const bad = await company.call('o', 'POST', '/api/tasks/by-ids', { ids: ['not-an-id'] })
    expect(bad.statusCode).toBe(400)
    const many = await company.call('o', 'POST', '/api/tasks/by-ids', { ids: Array.from({ length: 201 }, () => oldReport.id) })
    expect(many.statusCode).toBe(400)
  })
})
