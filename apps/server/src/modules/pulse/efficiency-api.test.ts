import type { EmployeeEfficiencyDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

const path = '/api/pulse/efficiency'

describe.skipIf(!TEST_DATABASE_URL)('employee efficiency API', { timeout: 30_000 }, () => {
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
    await testDb?.drop()
  })

  async function figures(viewer: Person, query = '') {
    const response = await company.call(viewer, 'GET', path + query)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    return response.json<EmployeeEfficiencyDto>()
  }

  it('reads the real submit and accept flow; self, manager and an explicit right may see it, a peer may not', async () => {
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401)
    const [task] = await testDb.db.insert(tasks).values({
      title: 'Отчёт руководителю', authorId: company.ids.m1, responsibleId: company.ids.e1,
      dueDate: '2099-12-04', dueTime: '16:00',
    }).returning()
    const submit = await company.call('e1', 'POST', `/api/tasks/${task!.id}/transition`, { to: 'done' })
    expect(submit.statusCode).toBe(200)
    const audit = await testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, task!.id))
    const submission = audit.find(row => row.type === 'task_submitted')!
    expect(submission.payload).toMatchObject({ dueDate: '2099-12-04', dueTime: '16:00', responsibleIds: [company.ids.e1] })
    expect((await figures('e1')).people).toEqual([{ userId: company.ids.e1, percent: null,
      accepted: 0, firstOnTime: 0, reworkedOnTime: 0, late: 0, overdue: 0 }])
    const accept = await company.call('m1', 'POST', `/api/tasks/${task!.id}/review`, {
      action: 'accept', submissionEventId: submission.id,
    })
    expect(accept.statusCode).toBe(200)
    const self = await figures('e1')
    expect(self.people).toEqual([{ userId: company.ids.e1, percent: 100,
      accepted: 1, firstOnTime: 1, reworkedOnTime: 0, late: 0, overdue: 0 }])
    expect(await figures('e1', '?period=all')).toEqual(self)
    expect((await figures('m1')).people).toContainEqual(self.people[0])
    expect((await figures('e2')).people.map(person => person.userId)).toEqual([company.ids.e2])
    await grantPerson(testDb.db, company.ids.e2, { see_pulse: true })
    expect((await figures('e2')).people).toContainEqual(self.people[0])
    await grantPerson(testDb.db, company.ids.e2, { see_pulse: false })
    expect((await figures('e2')).people.map(person => person.userId)).toEqual([company.ids.e2])
  })
})
