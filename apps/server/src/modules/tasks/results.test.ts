import type { Task } from '@task-manager/shared/model'
import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { TaskService } from './service'

describe.skipIf(!TEST_DATABASE_URL)('task results through the shared server service', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const row = async (id: string) => (await testDb.db.select().from(tasks).where(eq(tasks.id, id)))[0]!
  const completed = (id: string) => testDb.db.select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, id), eq(taskEvents.type, 'task_completed'))).orderBy(asc(taskEvents.at))
  const submissions = (id: string) => testDb.db.select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, id), eq(taskEvents.type, 'task_submitted'))).orderBy(asc(taskEvents.at))
  const review = async (id: string, action: 'accept' | 'return', comment?: string) => company.call('m1', 'POST', `/api/tasks/${id}/review`, {
    action, submissionEventId: (await submissions(id)).at(-1)!.id, ...(action === 'return' ? { comment } : {}),
  })
  const transition = (who: Person, id: string, body: Record<string, unknown>) => company.call(who, 'POST', `/api/tasks/${id}/transition`, body)

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  async function create(extra: Record<string, unknown> = {}): Promise<Task> {
    const response = await company.call('m1', 'POST', '/api/tasks', {
      title: 'Результат', responsibleId: company.ids.e1, dueDate: '2099-02-03', ...extra,
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  it('keeps the old default and persists requirements for ordinary and batch-created tasks', async () => {
    const legacy = await create()
    expect(legacy.requireResultComment).toBe(false)
    expect((await transition('e1', legacy.id, { to: 'done' })).statusCode).toBe(200)
    const task = await create({ requireResultComment: true,
      subtasks: [{ title: 'Своя сдача', responsibleId: company.ids.e2, dueDate: '2099-02-03', requireResultComment: true }],
    })
    const child = await testDb.db.select().from(tasks).where(eq(tasks.parentId, task.id))
    expect(task.requireResultComment).toBe(true)
    expect(child).toHaveLength(1)
    expect(child[0]!.requireResultComment).toBe(true)
  })

  it.each([undefined, '', '   ', '123456789', '  123456789  '])('rejects missing/short results without a transition (%s)', async (resultComment) => {
    const task = await create({ requireResultComment: true })
    const before = await row(task.id)
    const response = await transition('e1', task.id, { to: 'done', resultComment, comment: 'A reason is not a result' })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json().error).toBe('result_required')
    expect(await row(task.id)).toEqual(before)
    expect(await completed(task.id)).toHaveLength(0)
  })

  it('normalizes a valid result, stores its immutable snapshot and keeps transition comments separate', async () => {
    const task = await create({ requireResultComment: true })
    const response = await transition('e1', task.id, { to: 'done', resultComment: '  1234567890  ', comment: 'Отдельный комментарий' })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({ status: 'review', resultComment: '1234567890', lastSubmittedAt: expect.any(String) })
    expect((await submissions(task.id))[0]!.payload).toMatchObject({ resultComment: '1234567890', comment: 'Отдельный комментарий' })
    expect((await review(task.id, 'return', 'Доработка')).statusCode).toBe(200)
    expect((await transition('e1', task.id, { to: 'done' })).json().error).toBe('result_required')
    expect((await transition('e1', task.id, { to: 'done', resultComment: 'Следующий результат' })).statusCode).toBe(200)
    expect((await submissions(task.id)).map((event) => event.payload.resultComment)).toEqual(['1234567890', 'Следующий результат'])
    expect((await review(task.id, 'accept')).statusCode).toBe(200)
    expect((await completed(task.id)).map((event) => event.payload.resultComment)).toEqual(['Следующий результат'])
  })

  it('requires edit rights to change the flag and does not allow result patching', async () => {
    const task = await create({ requireResultComment: true })
    expect((await company.call('e1', 'PATCH', `/api/tasks/${task.id}`, { requireResultComment: false })).statusCode).toBe(403)
    expect((await row(task.id)).requireResultComment).toBe(true)
    expect((await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { resultComment: 'Not a completion' })).statusCode).toBe(200)
    expect((await row(task.id)).resultComment).toBeNull()
    expect((await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { requireResultComment: false })).statusCode).toBe(200)
    expect((await transition('e1', task.id, { to: 'done', resultComment: 'Short' })).statusCode).toBe(200)
    expect((await row(task.id)).resultComment).toBe('Short')
  })

  it('preserves document requirements and does not require a result for cancellation', async () => {
    const task = await create({ requireResultComment: true, requiresDocument: true })
    expect((await transition('e1', task.id, { to: 'done', resultComment: 'Достаточный результат' })).json().error).toBe('document_required')
    expect((await transition('m1', task.id, { to: 'done', cancelled: true, comment: 'Уже не требуется' })).statusCode).toBe(200)
    expect(await row(task.id)).toMatchObject({ cancelled: true, resultComment: null })
    expect(await completed(task.id)).toHaveLength(0)
  })

  it('does not bulk-close a child requiring its own result even with a valid parent result', async () => {
    const parent = await create({ requireResultComment: true })
    const child = await create({ parentId: parent.id, requireResultComment: true, resultComment: 'Ignored create field' })
    const response = await transition('e1', parent.id, { to: 'done', withSubtasks: true, resultComment: 'Результат родителя' })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json()).toMatchObject({ error: 'subtasks_open', subtasks: [{ id: child.id }] })
    expect((await row(parent.id)).status).toBe('new')
    expect((await row(child.id)).status).toBe('new')
    expect((await transition('e1', child.id, { to: 'done', resultComment: 'Свой результат подзадачи' })).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done', resultComment: 'Результат родителя' })).json().error).toBe('subtasks_open')
    expect((await review(child.id, 'accept')).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done', resultComment: 'Результат родителя' })).statusCode).toBe(200)
  })

  it('does not allow direct service callers to bypass the minimum or maximum', async () => {
    const task = await create({ requireResultComment: true })
    const service = new TaskService(testDb.db)
    const actor = { id: company.ids.e1, role: 'member' as const, isAdmin: false }
    await expect(service.transition(actor, task.id, { to: 'done', resultComment: '123456789' })).rejects.toMatchObject({ status: 400, body: { error: 'result_required' } })
    await expect(service.transition(actor, task.id, { to: 'done', resultComment: 'x'.repeat(10001) })).rejects.toHaveProperty('name', 'ZodError')
    expect((await row(task.id)).status).toBe('new')
  })
})
