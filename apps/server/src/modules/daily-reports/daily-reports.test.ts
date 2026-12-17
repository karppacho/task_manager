import { randomUUID } from 'node:crypto'
import type {
  DailyReportDay, DailyReportOwnItemInput, DailyReportTaskRef, DailyReportsResponse, EmployeeEfficiencyDto,
  RatingRangeDto, SaveDailyReportInput, WorkspaceDto,
} from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { dailyReportDays, dailyReportOwnItems, taskEvents, tasks, users } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { sendDueDailyReportReminders } from './scheduler'

const path = '/api/daily-reports'
const dueDate = '2099-12-31'

describe.skipIf(!TEST_DATABASE_URL)('daily reports', { timeout: 30_000 }, () => {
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

  async function days(who: Person) {
    const response = await company.call(who, 'GET', path)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    return response.json<DailyReportsResponse>()
  }

  async function remind(who: Person, date: string) {
    const [day] = await testDb.db.insert(dailyReportDays).values({
      userId: company.ids[who], date, remindedAt: new Date(`${date}T17:30:00+03:00`),
    }).returning()
    return day!
  }

  async function assigned(author: Person, responsible: Person, title: string, extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [task] = await testDb.db.insert(tasks).values({
      authorId: company.ids[author], responsibleId: company.ids[responsible], title, dueDate,
      createdAt: new Date('2026-12-01T10:00:00Z'), ...extra,
    }).returning()
    return task!
  }

  function save(who: Person, date: string, input: SaveDailyReportInput) {
    return company.call(who, 'PUT', `${path}/${date}`, input)
  }

  async function points(who: Person) {
    const response = await company.call(who, 'GET', '/api/rating?period=all')
    expect(response.statusCode).toBe(200)
    return response.json<RatingRangeDto>().rows.find(row => row.userId === company.ids[who])?.points ?? 0
  }

  async function taskInWorkspace(who: Person, id: string) {
    const response = await company.call(who, 'GET', '/api/workspace')
    expect(response.statusCode).toBe(200)
    return response.json<WorkspaceDto>().tasks.find(task => task.id === id)
  }

  it('creates exactly one reminder at the Moscow schedule or weekday fallback, even on overlapping runs and retries', async () => {
    const date = '2026-12-14' // Monday
    await testDb.db.update(users).set({ workSchedule: { days: [1], from: '10:00', to: '19:00', format: 'office' } })
      .where(eq(users.id, company.ids.e1))
    await testDb.db.update(users).set({ workSchedule: { days: [2], from: '10:00', to: '19:00', format: 'office' } })
      .where(eq(users.id, company.ids.m2))

    const tick = (time: string) => sendDueDailyReportReminders(testDb.db, new Date(`${date}T${time}+03:00`))
    const stored = () => testDb.db.select().from(dailyReportDays).where(eq(dailyReportDays.date, date))

    await tick('17:29:59.999')
    expect(await stored()).toEqual([])

    await Promise.all([tick('17:30:00'), tick('17:30:00')])
    const fallback = (await stored()).filter(row => row.userId === company.ids.e2)
    expect(fallback).toEqual([expect.objectContaining({ remindedAt: new Date(`${date}T14:30:00Z`), shiftEndsAt: null })])

    await tick('18:29:59.999')
    expect((await stored()).filter(row => row.userId === company.ids.e1)).toEqual([])

    await Promise.all([tick('18:30:00'), tick('18:30:00')])
    await tick('19:05:00')
    const rows = await stored()
    expect(rows.filter(row => row.userId === company.ids.e1)).toEqual([expect.objectContaining({
      remindedAt: new Date(`${date}T15:30:00Z`), shiftEndsAt: new Date(`${date}T16:00:00Z`),
    })])
    expect(rows.filter(row => row.userId === company.ids.e2)).toEqual(fallback)
    expect(rows.some(row => row.userId === company.ids.m2 || row.userId === company.ids.x)).toBe(false)
    const empty = await company.call('m2', 'GET', `${path}/latest`)
    expect(empty.statusCode).toBe(200)
    expect(empty.json<DailyReportDay | null>()).toBeNull()
    expect((await days('e1')).days).toContainEqual({
      date, reminder: { id: rows.find(row => row.userId === company.ids.e1)!.id,
        sentAt: `${date}T15:30:00.000Z`, shiftEndsAt: `${date}T16:00:00.000Z` }, report: null,
    })
  })

  it('keeps the employee inbox private and gives supervisors only submitted history', async () => {
    const date = '2026-12-15'
    const reminder = await remind('e1', date)
    const task = await assigned('m1', 'e1', 'Перенесённая задача из прежних данных')
    const unrelated = await assigned('m2', 'e3', 'Работа другой ветки')
    const later = await assigned('m1', 'e1', 'Задача следующего дня по Москве', { createdAt: new Date(`${date}T21:00:00Z`) })
    const historyPath = `${path}/history/${company.ids.e1}`

    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401)
    expect((await company.call('m1', 'GET', historyPath)).json<DailyReportDay[]>()).toEqual([])
    const candidates = (await days('e1')).candidateTasks
    expect(candidates).toContainEqual({ id: task.id, title: task.title, createdDate: '2026-12-01' })
    expect(candidates.some(candidate => candidate.id === later.id)).toBe(false)
    expect(candidates.some(candidate => candidate.id === unrelated.id)).toBe(false)
    expect((await save('e1', date, { expectedVersion: 0, workedTaskIds: [unrelated.id], ownItems: [] })).statusCode).toBe(409)
    expect((await save('e1', date, { expectedVersion: 0, workedTaskIds: [later.id], ownItems: [] })).statusCode).toBe(409)
    expect((await save('e2', date, { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] })).statusCode).toBe(404)

    const result = await save('e1', date, { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] })
    expect(result.statusCode).toBe(200)
    const day = result.json<DailyReportDay>()
    expect(day).toMatchObject({ reminder: { id: reminder.id }, report: { version: 1, workedTasks: [{ id: task.id, title: task.title }] } })
    expect((await days('e1')).days).toContainEqual(day)
    expect((await days('e2')).days.some(row => row.date === date)).toBe(false)
    expect((await taskInWorkspace('e1', task.id))?.status).toBe('new')

    for (const who of ['m1', 'd1', 'o'] as const) {
      const history = await company.call(who, 'GET', historyPath)
      expect(history.statusCode).toBe(200)
      expect(history.headers['cache-control']).toBe('no-store')
      expect(history.json<DailyReportDay[]>()).toEqual([{ ...day, reminder: null }])
      expect((await days(who)).days.some(row => row.report?.id === day.report?.id)).toBe(false)
    }
    for (const who of ['e2', 'm2', 'adm'] as const) {
      expect((await company.call(who, 'GET', historyPath)).statusCode).toBe(404)
    }
  })

  it('uses the selected Moscow day and task lifecycle, including tasks closed afterward but not a whole day waiting for review', async () => {
    const date = '2026-12-18'
    const latestDate = '2026-12-21'
    const start = new Date(`${date}T00:00:00+03:00`)
    const end = new Date('2026-12-19T00:00:00+03:00')
    const before = new Date(start.getTime() - 1)
    const lastInstant = new Date(end.getTime() - 1)
    const after = new Date('2026-12-20T12:00:00+03:00')
    await remind('l2', date)
    await remind('l2', latestDate)
    const submitAtStart = await assigned('d1', 'l2', 'Сдача ровно в полночь', { status: 'review', lastSubmittedAt: start })
    const closedAtEnd = await assigned('d1', 'l2', 'Приёмка в конце дня', { status: 'done', lastSubmittedAt: before, completedAt: lastInstant })
    const waiting = await assigned('d1', 'l2', 'Весь день ждала проверки', { status: 'done', lastSubmittedAt: before, completedAt: end })
    const activeEarlier = await assigned('d1', 'l2', 'Была в работе, но сдана позже', { status: 'done', lastSubmittedAt: end, completedAt: after })
    const legacyActive = await assigned('d1', 'l2', 'Была в работе, сохранилась только дата завершения', { status: 'done', completedAt: end })
    const legacyClosed = await assigned('d1', 'l2', 'Завершена ранее, сохранилось только начало', { status: 'done', completedAt: before })
    const reopenedLater = await assigned('d1', 'l2', 'Возвращена только после отчётного дня', { status: 'in_progress' })
    const createdAtEnd = await assigned('d1', 'l2', 'Создана уже завтра', { createdAt: end })
    const cancelled = await assigned('d1', 'l2', 'Отменённая задача', { status: 'done', cancelled: true, completedAt: start })
    const declined = await assigned('d1', 'l2', 'Отклонённая задача', { declinedAt: start, declineComment: 'Нет доступа к материалам' })
    await testDb.db.insert(taskEvents).values([
      { taskId: submitAtStart.id, type: 'task_submitted', at: start },
      { taskId: closedAtEnd.id, type: 'task_submitted', at: before },
      { taskId: closedAtEnd.id, type: 'task_completed', at: lastInstant },
      { taskId: waiting.id, type: 'task_submitted', at: before },
      { taskId: waiting.id, type: 'task_completed', at: end },
      { taskId: activeEarlier.id, type: 'task_started', at: before },
      { taskId: activeEarlier.id, type: 'task_submitted', at: end },
      { taskId: activeEarlier.id, type: 'task_completed', at: after },
      { taskId: legacyClosed.id, type: 'task_started', at: legacyClosed.createdAt },
      { taskId: reopenedLater.id, type: 'task_submitted', at: before },
      { taskId: reopenedLater.id, type: 'task_returned', at: after },
    ])

    const candidates = await company.call('l2', 'GET', `${path}/candidates/${date}`)
    expect(candidates.statusCode).toBe(200)
    expect(candidates.headers['cache-control']).toBe('no-store')
    const eligible = [submitAtStart, closedAtEnd, activeEarlier, legacyActive]
    const refs = eligible.map(({ id, title }) => ({ id, title }))
    expect(candidates.json<DailyReportTaskRef[]>()).toHaveLength(refs.length)
    expect(candidates.json<DailyReportTaskRef[]>()).toEqual(expect.arrayContaining(refs))
    expect((await days('l2')).candidateTasks.map(task => task.id).sort()).toEqual([createdAtEnd.id, reopenedLater.id].sort())
    const latest = await company.call('l2', 'GET', `${path}/latest`)
    expect(latest.statusCode).toBe(200)
    expect(latest.json<DailyReportDay>()).toEqual((await days('l2')).days.find(day => day.date === latestDate))
    expect((await company.call('l2', 'GET', `${path}/candidates/2026-12-20`)).statusCode).toBe(404)

    for (const task of [waiting, reopenedLater, createdAtEnd, cancelled, declined, legacyClosed]) {
      expect((await save('l2', date, { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] })).statusCode).toBe(409)
    }
    const saved = await save('l2', date, { expectedVersion: 0, workedTaskIds: eligible.map(task => task.id), ownItems: [] })
    expect(saved.statusCode).toBe(200)
    expect(saved.json<DailyReportDay>().report?.workedTasks).toEqual(refs)
  })

  it('requires an owned day and stops offering a private task once its assignee changes', async () => {
    const date = '2026-12-22'
    const url = `${path}/candidates/${date}`
    await remind('e1', date)
    const task = await assigned('m1', 'e1', 'Доступна только участникам', { visibility: 'private' })
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
    expect((await company.call('m1', 'GET', url)).statusCode).toBe(404)
    expect((await company.call('e1', 'GET', url)).json<DailyReportTaskRef[]>()).toContainEqual({ id: task.id, title: task.title })

    const changed = await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, {
      responsibleId: company.ids.e2, title: 'Новое название недоступной задачи',
    })
    expect(changed.statusCode).toBe(200)
    expect((await company.call('e1', 'GET', `/api/tasks/${task.id}`)).statusCode).toBe(404)
    const later = await company.call('e1', 'GET', url)
    expect(later.statusCode).toBe(200)
    expect(later.json<DailyReportTaskRef[]>().some(row => row.id === task.id)).toBe(false)
    expect((await days('e1')).candidateTasks.some(row => row.id === task.id)).toBe(false)
    expect((await save('e1', date, { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] })).statusCode).toBe(409)
  })

  it('uses the date of participation for current assignees and coexecutors when adding work to an older report', async () => {
    const date = '2026-12-17'
    const end = new Date('2026-12-18T00:00:00+03:00')
    const during = new Date(`${date}T11:00:00+03:00`)
    await remind('e1', date)
    await remind('e2', date)
    const lateAssignee = await assigned('m1', 'e1', 'Ответственный со следующего дня', { visibility: 'private' })
    const lateTeammate = await assigned('m1', 'e1', 'Ещё один ответственный со следующего дня', { visibility: 'private' })
    const lateCoexecutor = await assigned('m1', 'e1', 'Соисполнитель со следующего дня')
    const promoted = await assigned('m1', 'e1', 'Соисполнитель в этот день, позже стал ответственным')
    const legacy = await assigned('m1', 'e2', 'Старая задача без истории назначений')
    const reassign = async (id: string) => {
      expect((await company.call('m1', 'PATCH', `/api/tasks/${id}`, { responsibleId: company.ids.e2 })).statusCode).toBe(200)
      await testDb.db.update(taskEvents).set({ at: end }).where(and(eq(taskEvents.taskId, id), eq(taskEvents.type, 'task_updated')))
    }
    const addCoexecutor = async (id: string, at: Date) => {
      expect((await company.call('m1', 'PUT', `/api/tasks/${id}/coexecutors`, { userIds: [company.ids.e2] })).statusCode).toBe(200)
      await testDb.db.update(taskEvents).set({ at }).where(and(eq(taskEvents.taskId, id), eq(taskEvents.type, 'coexecutors_changed')))
    }
    await reassign(lateAssignee.id)
    const addition = await company.call('m1', 'POST', `/api/tasks/${lateTeammate.id}/responsibles`, { responsibleIds: [company.ids.e2] })
    expect(addition.statusCode, addition.body).toBe(200)
    await testDb.db.update(taskEvents).set({ at: end }).where(and(eq(taskEvents.taskId, lateTeammate.id), eq(taskEvents.type, 'task_updated')))
    await addCoexecutor(lateCoexecutor.id, end)
    await addCoexecutor(promoted.id, during)
    await reassign(promoted.id)

    const response = await company.call('e2', 'GET', `${path}/candidates/${date}`)
    expect(response.statusCode).toBe(200)
    const candidateIds = response.json<DailyReportTaskRef[]>().map(task => task.id)
    expect(candidateIds).toEqual(expect.arrayContaining([promoted.id, legacy.id]))
    for (const task of [lateAssignee, lateCoexecutor, lateTeammate]) {
      expect(candidateIds).not.toContain(task.id)
      expect((await save('e2', date, { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] })).statusCode).toBe(409)
    }
    const former = await company.call('e1', 'GET', `${path}/candidates/${date}`)
    expect(former.statusCode).toBe(200)
    expect(former.json<DailyReportTaskRef[]>().map(task => task.id)).not.toContain(lateAssignee.id)
    expect(former.json<DailyReportTaskRef[]>().map(task => task.id)).toContain(lateTeammate.id)
    expect((await save('e1', date, { expectedVersion: 0, workedTaskIds: [lateAssignee.id], ownItems: [] })).statusCode).toBe(409)
    expect((await save('e2', date, { expectedVersion: 0, workedTaskIds: [promoted.id, legacy.id], ownItems: [] })).statusCode).toBe(200)
  })

  it('edits one report and one ordinary task; a worked mark and active task give no points, completion gives exactly two once', async () => {
    const date = '2026-12-16'
    const day = await remind('e2', date)
    const task = await assigned('m1', 'e2', 'Задача для отметки о работе')
    const baseline = await points('e2')
    const worked = { expectedVersion: 0, workedTaskIds: [task.id], ownItems: [] }
    const initial = await save('e2', date, worked)
    expect(initial.statusCode).toBe(200)
    const initialReport = initial.json<DailyReportDay>().report!
    expect(await points('e2')).toBe(baseline)

    const own: DailyReportOwnItemInput = { id: randomUUID(), title: 'Моё дело', dueDate, status: 'active' }
    const adding = { ...worked, expectedVersion: 1, ownItems: [own] }
    const added = await Promise.all([save('e2', date, adding), save('e2', date, adding)])
    expect(added.map(response => response.statusCode)).toEqual([200, 200])
    const activeDay = added[0]!.json<DailyReportDay>()
    expect(added[1]!.json<DailyReportDay>()).toEqual(activeDay)
    const taskId = activeDay.report!.ownItems[0]!.taskId
    expect(await taskInWorkspace('e2', taskId)).toMatchObject({
      id: taskId, title: own.title, dueDate, authorId: company.ids.e2, responsibleId: company.ids.e2, status: 'in_progress',
    })
    expect(await points('e2')).toBe(baseline)

    const completed = { ...own, status: 'completed' } as const
    const completing = { ...adding, expectedVersion: 2, ownItems: [completed] }
    const compete = { ...adding, expectedVersion: 2, ownItems: [{ ...completed, title: 'Другое название того же дела' }] }
    const competing = await Promise.all([save('e2', date, completing), save('e2', date, compete)])
    expect(competing.map(response => response.statusCode).sort()).toEqual([200, 409])
    const savedDay = competing.find(response => response.statusCode === 200)!.json<DailyReportDay>()
    const acceptedInput = competing[0]!.statusCode === 200 ? completing : compete
    expect(savedDay.report).toMatchObject({
      id: initialReport.id, messageId: initialReport.messageId, version: 3,
      ownItems: [{ ...acceptedInput.ownItems[0], taskId }],
    })
    const retries = await Promise.all([save('e2', date, acceptedInput), save('e2', date, acceptedInput)])
    expect(retries.map(response => response.statusCode)).toEqual([200, 200])
    expect(retries.map(response => response.json<DailyReportDay>())).toEqual([savedDay, savedDay])
    expect((await days('e2')).days.filter(row => row.date === date)).toEqual([savedDay])
    expect(await taskInWorkspace('e2', taskId)).toMatchObject({ status: 'done', title: acceptedInput.ownItems[0].title })
    expect(await points('e2')).toBe(baseline + 2)
    expect(await testDb.db.select().from(dailyReportOwnItems).where(eq(dailyReportOwnItems.dayId, day.id))).toHaveLength(1)
    expect(await testDb.db.select().from(taskEvents).where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'task_completed')))).toHaveLength(1)

    const figures = await company.call('e2', 'GET', '/api/pulse/efficiency')
    expect(figures.statusCode).toBe(200)
    expect(figures.json<EmployeeEfficiencyDto>().people).toContainEqual(expect.objectContaining({
      userId: company.ids.e2, percent: null, accepted: 0,
    }))

    const removing = await save('e2', date, { ...worked, expectedVersion: 3 })
    expect(removing.statusCode).toBe(200)
    expect(removing.json<DailyReportDay>().report).toMatchObject({ id: initialReport.id, version: 4, ownItems: [] })
    expect(await taskInWorkspace('e2', taskId)).toMatchObject({ status: 'done' })
    expect(await points('e2')).toBe(baseline + 2)
  })

  it('rolls back a completed first item, its events and the report when a later item fails, then accepts a corrected retry', async () => {
    const date = '2026-12-17'
    const day = await remind('e3', date)
    const baseline = await points('e3')
    const before = await testDb.db.select().from(taskEvents)
    const valid: DailyReportOwnItemInput = { id: randomUUID(), title: 'Принимаемый пункт', dueDate, status: 'completed' }
    const invalid: DailyReportOwnItemInput = { id: randomUUID(), title: 'Срок прошёл', dueDate: '2000-01-01', status: 'active' }
    const input = { expectedVersion: 0, workedTaskIds: [], ownItems: [valid, invalid] }

    const rejected = await save('e3', date, input)
    expect(rejected.statusCode).toBe(400)
    expect(await testDb.db.select().from(tasks).where(eq(tasks.authorId, company.ids.e3))).toEqual([])
    expect(await testDb.db.select().from(taskEvents)).toEqual(before)
    expect(await testDb.db.select().from(dailyReportOwnItems).where(eq(dailyReportOwnItems.dayId, day.id))).toEqual([])
    expect(await testDb.db.select().from(dailyReportDays).where(eq(dailyReportDays.id, day.id))).toEqual([day])
    expect(await points('e3')).toBe(baseline)

    const retry = await save('e3', date, { ...input, ownItems: [valid] })
    expect(retry.statusCode).toBe(200)
    const report = retry.json<DailyReportDay>().report!
    expect(report).toMatchObject({ version: 1, ownItems: [valid] })
    expect(await taskInWorkspace('e3', report.ownItems[0]!.taskId)).toMatchObject({ status: 'done' })
    expect(await points('e3')).toBe(baseline + 2)
  })
})
