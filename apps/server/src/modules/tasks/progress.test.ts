import type { Actor, TaskProgressResponse } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskAdditionalResponsibles, taskCoexecutors, taskObservers, taskProgressEntries, taskProgressModes, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { getTaskProgress, updateTaskProgress } from './progress-service'

const path = (id: string) => `/api/tasks/${id}/progress`

describe.skipIf(!TEST_DATABASE_URL)('task progress', { timeout: 30_000 }, () => {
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

  const actor = (who: Person): Actor => ({ id: company.ids[who], role: 'member', isAdmin: false })
  const read = (who: Person, taskId: string) => company.call(who, 'GET', path(taskId))
  const put = (who: Person, taskId: string, input: object) => company.call(who, 'PUT', path(taskId), input)

  async function createTask(extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [task] = await testDb.db.insert(tasks).values({
      authorId: company.ids.m1, responsibleId: company.ids.e1, title: 'Progress test task', dueDate: '2099-12-31', ...extra,
    }).returning()
    return task!
  }

  async function addResponsible(taskId: string, who: Person) {
    await testDb.db.insert(taskAdditionalResponsibles).values({ taskId, userId: company.ids[who] })
  }

  it('shares reads with task viewers and reserves writes for the exact task roles', async () => {
    const { id } = await createTask({ visibility: 'private' })
    expect((await app.inject({ method: 'GET', url: path(id) })).statusCode).toBe(401)
    expect((await read('e3', id)).statusCode).toBe(404)
    expect((await put('e3', id, { enabled: true })).statusCode).toBe(404)
    expect((await read('e1', 'invalid-id')).statusCode).toBe(404)
    expect((await read('e1', id)).json<TaskProgressResponse>()).toMatchObject({
      enabled: false, canSetMode: true, canRecord: false, history: [],
    })
    expect((await put('e1', id, { percent: 45 })).statusCode).toBe(409)
    expect((await put('m1', id, { enabled: true, percent: 30 })).statusCode).toBe(403)
    expect((await read('e1', id)).json<TaskProgressResponse>().enabled).toBe(false)
    expect((await put('m1', id, { enabled: true })).statusCode).toBe(200)
    expect((await put('m1', id, { percent: 30 })).statusCode).toBe(403)
    await addResponsible(id, 'e2')
    expect((await put('e2', id, { percent: 35 })).statusCode).toBe(200)
    await testDb.db.insert(taskCoexecutors).values({ taskId: id, userId: company.ids.e3 })
    await testDb.db.insert(taskObservers).values({ taskId: id, userId: company.ids.z })
    for (const who of ['o', 'adm', 'e3', 'z'] as const) {
      const response = await read(who, id)
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
      expect(response.json<TaskProgressResponse>()).toMatchObject({
        enabled: true, canSetMode: false, canRecord: false, history: [{ percent: 35, recordedBy: company.ids.e2 }],
      })
      expect((await put(who, id, { enabled: false })).statusCode).toBe(403)
      expect((await put(who, id, { percent: 40 })).statusCode).toBe(403)
    }
    for (const payload of [{}, { percent: -1 }, { percent: 101 }, { percent: 25.5 }, { percent: '25' },
      { percent: 25, date: '2026-12-14' }, { enabled: false, percent: 25 }]) {
      expect((await put('e1', id, payload)).statusCode).toBe(400)
    }
  })

  it('keeps the most recent mark of each Moscow day and never completes the task at 100%', async () => {
    const { id } = await createTask()
    await addResponsible(id, 'e2')
    const first = new Date('2026-12-14T20:59:59.998Z')
    const replacement = new Date('2026-12-14T20:59:59.999Z')
    const midnight = new Date('2026-12-14T21:00:00.000Z')
    await updateTaskProgress(testDb.db, actor('e1'), id, { enabled: true, percent: 10 }, first)
    await updateTaskProgress(testDb.db, actor('e2'), id, { percent: 25 }, replacement)
    expect(await updateTaskProgress(testDb.db, actor('e1'), id, { percent: 100 }, midnight)).toEqual({
      enabled: true, today: '2026-12-15', canSetMode: true, canRecord: true,
      history: [
        { date: '2026-12-15', percent: 100, recordedBy: company.ids.e1, recordedAt: midnight.toISOString() },
        { date: '2026-12-14', percent: 25, recordedBy: company.ids.e2, recordedAt: replacement.toISOString() },
      ],
    })
    const [task] = await testDb.db.select().from(tasks).where(eq(tasks.id, id))
    expect(task).toMatchObject({ status: 'new', completedAt: null, lastSubmittedAt: null })

    const disabled = await updateTaskProgress(testDb.db, actor('e2'), id, { enabled: false }, midnight)
    expect(disabled).toMatchObject({ enabled: false, canRecord: false })
    expect(disabled.history).toHaveLength(2)
    expect(await getTaskProgress(testDb.db, actor('e1'), id.toUpperCase(), midnight)).toEqual(disabled)
    const reenabled = await updateTaskProgress(testDb.db, actor('m1'), id, { enabled: true }, midnight)
    expect(reenabled.history).toEqual(disabled.history)
  })

  it('rechecks assignment and blocks progress writes in review, done, cancelled and declined tasks', async () => {
    const { id } = await createTask()
    expect((await put('e1', id, { enabled: true, percent: 0 })).statusCode).toBe(200)
    await testDb.db.update(tasks).set({ responsibleId: company.ids.e2 }).where(eq(tasks.id, id))
    expect((await put('e1', id, { percent: 30 })).statusCode).toBe(404)
    expect((await put('e2', id, { percent: 30 })).statusCode).toBe(200)
    for (const state of [
      { status: 'review' as const },
      { status: 'done' as const, completedAt: new Date() },
      { status: 'done' as const, completedAt: new Date(), cancelled: true },
      { status: 'new' as const, declinedAt: new Date(), declineComment: 'Declined' },
    ]) {
      await testDb.db.update(tasks).set({ cancelled: false, completedAt: null, ...state }).where(eq(tasks.id, id))
      expect((await put('e2', id, { percent: 50 })).statusCode).toBe(409)
      expect((await put('m1', id, { enabled: false })).statusCode).toBe(409)
      expect((await read('e2', id)).json<TaskProgressResponse>()).toMatchObject({
        enabled: true, canSetMode: false, canRecord: false, history: [{ percent: 30 }],
      })
    }
  })

  it('refuses obsolete web sessions before taking the task lock or changing the mode', async () => {
    const { id } = await createTask()
    const old = { ...actor('e1'), sessionId: 'beadbead-0000-4000-8000-0123456789ab' }
    await expect(updateTaskProgress(testDb.db, old, id, { enabled: true }, new Date())).rejects.toMatchObject({ status: 401, body: { error: 'unauthorized' } })
    expect((await read('e1', id)).json().enabled).toBe(false)
  })

  it('serializes competing writes and cascades stored data when the task is deleted', async () => {
    const { id } = await createTask({ status: 'in_progress' })
    await addResponsible(id, 'e2')
    const now = new Date('2026-12-14T12:00:00.000Z')
    await Promise.all([
      updateTaskProgress(testDb.db, actor('e1'), id, { enabled: true, percent: 40 }, now),
      updateTaskProgress(testDb.db, actor('e2'), id, { enabled: true, percent: 50 }, now),
    ])
    const { history } = await getTaskProgress(testDb.db, actor('e1'), id, now)
    expect(history).toHaveLength(1)
    expect([40, 50]).toContain(history[0]?.percent)
    expect(history[0]?.recordedBy).toBe(history[0]?.percent === 40 ? company.ids.e1 : company.ids.e2)
    await expect(testDb.db.update(taskProgressEntries).set({ percent: 101 }).where(eq(taskProgressEntries.taskId, id)))
      .rejects.toMatchObject({ cause: { code: '23514' } })

    await testDb.db.delete(tasks).where(eq(tasks.id, id))
    expect(await testDb.db.select().from(taskProgressEntries).where(eq(taskProgressEntries.taskId, id))).toEqual([])
    expect(await testDb.db.select().from(taskProgressModes).where(eq(taskProgressModes.taskId, id))).toEqual([])
    expect((await read('e1', id)).statusCode).toBe(404)
  })
})
