import { randomUUID } from 'node:crypto'
import type { DailyReportDay, RatingRangeDto, RatingRowDto, SaveDailyReportInput, Task, TaskDetailsDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { dailyReportDays, taskEvents } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

const dueDate = '2099-12-31'

describe.skipIf(!TEST_DATABASE_URL)('direct manager rating bonus', { timeout: 30_000 }, () => {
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
    try { await app?.close() } finally { await testDb?.drop() }
  }, 60_000)

  async function create(author: Person, responsible: Person, title: string) {
    const response = await company.call(author, 'POST', '/api/tasks', {
      title, responsibleId: company.ids[responsible], dueDate,
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>().id
  }

  function submit(who: Person, taskId: string) {
    return company.call(who, 'POST', `/api/tasks/${taskId}/transition`, { to: 'done' })
  }

  async function details(who: Person, taskId: string) {
    const response = await company.call(who, 'GET', `/api/tasks/${taskId}`)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).not.toContain('ratingManagerIds')
    return response.json<TaskDetailsDto>()
  }

  function accept(who: Person, taskId: string, submissionEventId: string) {
    return company.call(who, 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId })
  }

  async function move(employee: Person, newManager: Person) {
    const managerId = company.ids[newManager]
    const response = await company.call('d1', 'PATCH', `/api/users/${company.ids[employee]}`, { managerId })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({ managerId })
  }

  async function rating() {
    const response = await company.call('o', 'GET', '/api/rating?period=all')
    expect(response.statusCode, response.body).toBe(200)
    return response.json<RatingRangeDto>().rows
  }

  function score(rows: RatingRowDto[], who: Person) {
    const { points = 0, done = 0, doneOnTime = 0 } = rows.find(row => row.userId === company.ids[who]) ?? {}
    return { points, done, doneOnTime }
  }

  it('awards two points to the employee and one to the direct manager at self-submission', async () => {
    const baseline = await rating()
    const taskId = await create('e1', 'e1', 'Собственная задача')
    await move('e1', 'l2')
    const response = await submit('e1', taskId)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json<Task>().status).toBe('done')
    expect((await submit('e1', taskId)).statusCode).toBe(409)
    await details('e1', taskId)

    await move('e1', 'm1')
    const completed = await rating()
    expect(score(completed, 'e1')).toEqual({ points: score(baseline, 'e1').points + 2, done: 1, doneOnTime: 1 })
    expect(score(completed, 'l2')).toEqual({ ...score(baseline, 'l2'), points: score(baseline, 'l2').points + 1 })
    expect(score(completed, 'm1')).toEqual(score(baseline, 'm1'))
    expect(score(completed, 'd1')).toEqual(score(baseline, 'd1'))
  })

  it('awards the assigning manager one point on acceptance for the manager recorded at submission', async () => {
    const baseline = await rating()
    const taskId = await create('m1', 'e2', 'Поручение непосредственного руководителя')

    const submitted = await submit('e2', taskId)
    expect(submitted.statusCode, submitted.body).toBe(200)
    expect(submitted.json<Task>().status).toBe('review')
    const submission = (await details('m1', taskId)).currentSubmission!
    expect(submission).not.toBeNull()
    const [submissionEvent] = await testDb.db.select().from(taskEvents).where(eq(taskEvents.id, submission.eventId))
    expect(submissionEvent).toMatchObject({ type: 'task_submitted', payload: { ratingManagerIds: [company.ids.m1] } })
    expect(score(await rating(), 'm1')).toEqual(score(baseline, 'm1'))

    await move('e2', 'l2')
    const accepted = await accept('m1', taskId, submission.eventId)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json<Task>().status).toBe('done')
    expect((await accept('m1', taskId, submission.eventId)).statusCode).toBe(409)
    await details('e2', taskId)

    const completed = await rating()
    const managerScore = { ...score(baseline, 'm1'), points: score(baseline, 'm1').points + 1 }
    expect(score(completed, 'm1')).toEqual(managerScore)
    expect(score(completed, 'l2')).toEqual(score(baseline, 'l2'))

    await move('e2', 'm1')
    const reopened = await company.call('m1', 'POST', `/api/tasks/${taskId}/transition`, { to: 'in_progress', comment: 'Уточнить результат' })
    expect(reopened.statusCode, reopened.body).toBe(200)
    expect((await submit('e2', taskId)).statusCode).toBe(200)
    const secondSubmission = (await details('m1', taskId)).currentSubmission!
    const acceptedAgain = await accept('m1', taskId, secondSubmission.eventId)
    expect(acceptedAgain.statusCode, acceptedAgain.body).toBe(200)
    expect(score(await rating(), 'm1')).toEqual(managerScore)
  })

  it('does not award the author or the direct manager for a task assigned by a higher manager', async () => {
    const baseline = await rating()
    const taskId = await create('d2', 'e3', 'Поручение руководителя направления')
    const submitted = await submit('e3', taskId)
    expect(submitted.statusCode, submitted.body).toBe(200)
    const submission = (await details('d2', taskId)).currentSubmission!
    const accepted = await accept('d2', taskId, submission.eventId)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json<Task>().status).toBe('done')

    const completed = await rating()
    expect(score(completed, 'd2')).toEqual(score(baseline, 'd2'))
    expect(score(completed, 'm2')).toEqual(score(baseline, 'm2'))
    expect(score(completed, 'e3').doneOnTime).toBe(score(baseline, 'e3').doneOnTime + 1)
  })

  it('awards the ordinary bonuses once for a completed own item in a daily report', async () => {
    const baseline = await rating()
    const date = '2026-12-16'
    await testDb.db.insert(dailyReportDays).values({
      userId: company.ids.e3, date, remindedAt: new Date(`${date}T17:30:00+03:00`),
    })
    const path = `/api/daily-reports/${date}`
    const input: SaveDailyReportInput = {
      expectedVersion: 0,
      workedTaskIds: [],
      ownItems: [{ id: randomUUID(), title: 'Завершённое своё дело', dueDate, status: 'completed' }],
    }
    const saved = await company.call('e3', 'PUT', path, input)
    expect(saved.statusCode, saved.body).toBe(200)
    const report = saved.json<DailyReportDay>().report!
    const retry = await company.call('e3', 'PUT', path, input)
    expect(retry.statusCode, retry.body).toBe(200)
    expect(retry.json<DailyReportDay>().report).toEqual(report)
    expect((await details('e3', report.ownItems[0]!.taskId)).task.status).toBe('done')

    const completed = await rating()
    expect(score(completed, 'e3').points).toBe(score(baseline, 'e3').points + 2)
    expect(score(completed, 'm2')).toEqual({ ...score(baseline, 'm2'), points: score(baseline, 'm2').points + 1 })
  })
})
