import type { SubtaskRefDto, Task } from '@task-manager/shared/model'
import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { attachments, checklistItems, notifications, taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

// The company: o → d1 → m1 → e1, e2 (src/test/company.ts). m1 sets the parent, e1 carries it and splits it for e2.
describe.skipIf(!TEST_DATABASE_URL)('completing a task with subtasks and a checklist', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const ids = () => company.ids
  const db = () => testDb.db

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  async function create(who: Person, body: Record<string, unknown>): Promise<Task> {
    const response = await company.call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2099-02-03', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  /** A parent (author m1, responsible e1) with two open subtasks (author e1, assigned to e2 and to e1). */
  async function family(extra: Record<string, unknown> = {}) {
    const parent = await create('m1', { title: 'Основная', responsibleId: ids().e1 })
    const first = await create('e1', { title: 'Первая', responsibleId: ids().e2, parentId: parent.id, ...extra })
    const second = await create('e1', { title: 'Вторая', responsibleId: ids().e1, parentId: parent.id })
    return { parent, first, second }
  }

  const transition = (who: Person, id: string, body: Record<string, unknown>) =>
    company.call(who, 'POST', `/api/tasks/${id}/transition`, body)
  const row = async (id: string) => (await db().select().from(tasks).where(eq(tasks.id, id)))[0]!
  const events = (id: string, type: string) =>
    db().select().from(taskEvents).where(and(eq(taskEvents.taskId, id), eq(taskEvents.type, type))).orderBy(asc(taskEvents.at))
  const accept = async (who: Person, id: string) => company.call(who, 'POST', `/api/tasks/${id}/review`, {
    action: 'accept', submissionEventId: (await events(id, 'task_submitted')).at(-1)!.id,
  })
  const addItem = async (who: Person, taskId: string, text: string, done = false) => {
    const response = await company.call(who, 'POST', `/api/tasks/${taskId}/checklist`, { text })
    expect(response.statusCode, response.body).toBe(201)
    const item = response.json<{ id: string }>()
    if (done) expect((await company.call(who, 'PATCH', `/api/checklist/${item.id}`, { done: true })).statusCode).toBe(200)
    return item.id
  }
  const items = (taskId: string) => db().select().from(checklistItems).where(eq(checklistItems.taskId, taskId))
  /** What the person was told about the task: the kind, the title and the body of each notification. */
  const notices = async (userId: string, taskId: string) =>
    (await db().select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.taskId, taskId)))).map((n) => ({
      kind: n.event,
      source: (n.payload as { event: string }).event,
      title: (n.payload as { title: string }).title,
      body: (n.payload as { body: string }).body,
    }))
  const closedNotice = async (userId: string, taskId: string) => (await notices(userId, taskId)).filter((n) => n.kind === 'closed')

  it('refuses the responsible and lists the open subtasks with their assignees', async () => {
    const { parent, first, second } = await family()
    for (const body of [{ to: 'done' }, { to: 'done', withSubtasks: true }]) {
      const response = await transition('e1', parent.id, body)
      expect(response.statusCode).toBe(400)
      const json = response.json<{ error: string; message: string; subtasks: SubtaskRefDto[] }>()
      expect(json.error).toBe('subtasks_open')
      expect(json.message).toContain('включая проверку')
      expect(json.subtasks).toEqual([
        { id: first.id, title: 'Первая', responsibleName: 'E2 Тестов' },
        { id: second.id, title: 'Вторая', responsibleName: 'E1 Тестов' },
      ])
    }
    expect((await row(parent.id)).status).not.toBe('done')
    expect((await row(first.id)).status).not.toBe('done')
    // A coexecutor, like anyone else who cannot close the task at all, is still told 403.
    expect((await transition('e2', parent.id, { to: 'done' })).statusCode).toBe(403)
  })

  it('forbids the author and the owner from submitting for the responsible and changes nothing', async () => {
    const { parent, first } = await family()
    for (const who of ['m1', 'o'] as const) {
      const response = await transition(who, parent.id, { to: 'done' })
      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject({ error: 'forbidden' })
    }
    expect((await row(parent.id)).status).not.toBe('done')
    expect((await row(first.id)).status).not.toBe('done')
  })

  it('never bulk-completes children or clears their refusal and keeps earlier completion history intact', async () => {
    const { parent, first, second } = await family()
    const closedEarlier = await create('e1', { title: 'Уже', responsibleId: ids().e2, parentId: parent.id })
    expect((await transition('e2', closedEarlier.id, { to: 'done' })).statusCode).toBe(200)
    expect((await accept('e1', closedEarlier.id)).statusCode).toBe(200)
    const closedAt = (await row(closedEarlier.id)).completedAt
    // A declined subtask must not be silently completed by the parent's author.
    const declined = await create('e1', { title: 'Отказ', responsibleId: ids().e2, parentId: parent.id })
    expect((await company.call('e2', 'POST', `/api/tasks/${declined.id}/decline`, { comment: 'Не успею' })).statusCode).toBe(200)

    const response = await transition('e1', parent.id, { to: 'done', withSubtasks: true })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json()).toMatchObject({ error: 'subtasks_open' })

    for (const sub of [first, second, declined]) {
      const after = await row(sub.id)
      expect(after).toMatchObject({ status: 'new', cancelled: false, completedAt: null, startedAt: null })
      expect(await events(sub.id, 'task_completed')).toHaveLength(0)
    }
    expect((await row(declined.id)).declinedAt).not.toBeNull()
    expect((await row(closedEarlier.id)).completedAt).toEqual(closedAt)
    expect(await events(closedEarlier.id, 'task_completed')).toHaveLength(1)
    expect((await events(closedEarlier.id, 'task_completed'))[0]!.payload).not.toHaveProperty('byParent')
  })

  it('ticks each checklist only on its own submission and does not notify about checklist history', async () => {
    const { parent, first, second } = await family()
    await addItem('m1', parent.id, 'Один')
    await addItem('m1', parent.id, 'Два', true)
    await addItem('e1', first.id, 'Подпункт')
    await addItem('e1', second.id, 'Ещё подпункт')

    expect((await transition('e1', parent.id, { to: 'done', withSubtasks: true })).statusCode).toBe(400)
    expect((await items(first.id)).every((item) => !item.done)).toBe(true)
    expect((await transition('e2', first.id, { to: 'done' })).statusCode).toBe(200)
    expect((await accept('e1', first.id)).statusCode).toBe(200)
    expect((await transition('e1', second.id, { to: 'done' })).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done', withSubtasks: true })).statusCode).toBe(200)
    for (const id of [parent.id, first.id, second.id]) expect((await items(id)).every((item) => item.done)).toBe(true)
    const done = await events(parent.id, 'checklist_items_done')
    expect(done).toHaveLength(1)
    expect(done[0]!.payload).toMatchObject({ count: 1 })
    expect(await events(first.id, 'checklist_items_done')).toHaveLength(1)
    for (const userId of [ids().m1, ids().e1, ids().e2, ids().o]) {
      for (const notice of await notices(userId, parent.id)) expect(notice.source).not.toBe('checklist_items_done')
    }
  })

  it('ticks the checklist when a task without subtasks is completed, and when a subtask is closed on its own', async () => {
    const plain = await create('m1', { title: 'Обычная', responsibleId: ids().e1 })
    await addItem('m1', plain.id, 'А')
    await addItem('m1', plain.id, 'Б', true)
    // Nothing to tick: no event.
    const clean = await create('m1', { title: 'Чистая', responsibleId: ids().e1 })
    await addItem('m1', clean.id, 'В', true)

    expect((await transition('e1', plain.id, { to: 'done' })).statusCode).toBe(200)
    expect((await items(plain.id)).every((item) => item.done)).toBe(true)
    expect((await events(plain.id, 'checklist_items_done'))[0]!.payload).toMatchObject({ count: 1 })
    expect((await transition('e1', clean.id, { to: 'done' })).statusCode).toBe(200)
    expect(await events(clean.id, 'checklist_items_done')).toHaveLength(0)

    const { parent, first } = await family()
    await addItem('e1', first.id, 'Подпункт')
    expect((await transition('e2', first.id, { to: 'done' })).statusCode).toBe(200)
    expect((await items(first.id)).every((item) => item.done)).toBe(true)
    expect(await events(first.id, 'checklist_items_done')).toHaveLength(1)
    expect((await row(parent.id)).status).not.toBe('done')
  })

  it('leaves the checklist as it is on cancel, and keeps the ticks on return to work', async () => {
    const { parent, first } = await family()
    await addItem('m1', parent.id, 'Один')
    await addItem('e1', first.id, 'Подпункт')
    expect((await transition('m1', parent.id, { to: 'done', cancelled: true, comment: 'Не нужна' })).statusCode).toBe(200)
    expect((await items(parent.id)).every((item) => !item.done)).toBe(true)
    expect((await items(first.id)).every((item) => !item.done)).toBe(true)
    expect(await events(parent.id, 'checklist_items_done')).toHaveLength(0)

    const other = await create('m1', { title: 'Вернём', responsibleId: ids().e1 })
    await addItem('m1', other.id, 'Пункт')
    expect((await transition('e1', other.id, { to: 'done' })).statusCode).toBe(200)
    expect((await accept('m1', other.id)).statusCode).toBe(200)
    expect((await transition('m1', other.id, { to: 'in_progress', comment: 'Ещё раз' })).statusCode).toBe(200)
    expect((await items(other.id)).every((item) => item.done)).toBe(true)
  })

  it('tells the assignees of cascaded cancellations, not the actor, and says nothing about points', async () => {
    const { parent, first, second } = await family()
    expect((await transition('m1', parent.id, { to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
    const [heard] = await closedNotice(ids().e2, first.id)
    expect(heard).toMatchObject({ title: 'Подзадача отменена · M1 Тестов' })
    expect(heard!.body).toContain('вместе с основной задачей «Основная»')
    // e1 is the author of both subtasks and the assignee of the second one: told once, as the author.
    expect(await closedNotice(ids().e1, second.id)).toHaveLength(1)
    // m1 closed everything and hears about none of it.
    expect(await closedNotice(ids().m1, first.id)).toHaveLength(0)
    const texts = (await db().select().from(notifications)).map((n) => JSON.stringify(n.payload)).join(' ').toLowerCase()
    expect(texts).not.toMatch(/балл|рейтинг/)
  })

  it('refuses a confirmed completion while a subtask that needs a document has none, then lets it through', async () => {
    const { parent, first, second } = await family({ requiresDocument: true })
    const response = await transition('e1', parent.id, { to: 'done', withSubtasks: true })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: 'subtasks_open',
    })
    expect((await row(parent.id)).status).not.toBe('done')
    expect((await row(second.id)).status).not.toBe('done')
    expect((await transition('e2', first.id, { to: 'done' })).json().error).toBe('document_required')

    await db().insert(attachments).values({
      taskId: first.id, storageKey: `doc-${first.id}`, fileName: 'акт.pdf', sizeBytes: 10, mime: 'application/pdf', uploadedBy: ids().e2,
    })
    expect((await transition('e2', first.id, { to: 'done' })).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done', withSubtasks: true })).statusCode).toBe(400)
    expect((await accept('e1', first.id)).statusCode).toBe(200)
    expect((await transition('e1', second.id, { to: 'done' })).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done', withSubtasks: true })).statusCode).toBe(200)
    expect((await row(first.id)).status).toBe('done')
  })

  it('cancels the open subtasks with the task without asking; the responsible still cannot cancel', async () => {
    const { parent, first, second } = await family()
    const closedEarlier = await create('e1', { title: 'Уже', responsibleId: ids().e2, parentId: parent.id })
    expect((await transition('e2', closedEarlier.id, { to: 'done' })).statusCode).toBe(200)
    expect((await accept('e1', closedEarlier.id)).statusCode).toBe(200)

    expect((await transition('e1', parent.id, { to: 'done', cancelled: true, comment: 'Не нужна' })).statusCode).toBe(403)
    expect((await transition('m1', parent.id, { to: 'done', cancelled: true, comment: 'Не нужна' })).statusCode).toBe(200)
    for (const sub of [first, second]) {
      expect(await row(sub.id)).toMatchObject({ status: 'done', cancelled: true })
      const [event] = await events(sub.id, 'task_cancelled')
      expect(event).toMatchObject({ payload: { byParent: { id: parent.id, title: 'Основная' } } })
    }
    expect(await row(closedEarlier.id)).toMatchObject({ cancelled: false })
    const [heard] = await closedNotice(ids().e2, first.id)
    expect(heard).toMatchObject({ title: 'Подзадача отменена · M1 Тестов' })
  })

  it('does not reopen the subtasks when the task goes back to work', async () => {
    const { parent, first } = await family()
    expect((await transition('m1', parent.id, { to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
    expect((await transition('m1', parent.id, { to: 'in_progress', comment: 'Ещё раз' })).statusCode).toBe(200)
    expect((await row(parent.id)).status).toBe('in_progress')
    expect((await row(first.id)).status).toBe('done')
  })

  it('frees the hot slot of a subtask cancelled with the task', async () => {
    const parent = await create('m1', { title: 'Основная', responsibleId: ids().e1 })
    const hot = await create('e1', { title: 'Горящая', responsibleId: ids().e2, parentId: parent.id, priority: 'hot' })
    const blocked = await company.call('m1', 'POST', '/api/tasks', {
      title: 'Ещё горящая', dueDate: '2099-02-03', responsibleId: ids().e2, priority: 'hot',
    })
    expect(blocked.statusCode).toBe(409)
    expect((await transition('m1', parent.id, { to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
    expect((await row(hot.id)).status).toBe('done')
    const again = await company.call('m1', 'POST', '/api/tasks', {
      title: 'Ещё горящая', dueDate: '2099-02-03', responsibleId: ids().e2, priority: 'hot',
    })
    expect(again.statusCode, again.body).toBe(201)
  })

  it('closes a task without open subtasks as before, with or without the confirmation', async () => {
    const parent = await create('m1', { title: 'Основная', responsibleId: ids().e1 })
    const sub = await create('e1', { title: 'Готовая', responsibleId: ids().e2, parentId: parent.id })
    expect((await transition('e2', sub.id, { to: 'done' })).statusCode).toBe(200)
    expect((await accept('e1', sub.id)).statusCode).toBe(200)
    expect((await transition('e1', parent.id, { to: 'done' })).statusCode).toBe(200)

    const lone = await create('m1', { title: 'Одна', responsibleId: ids().e1 })
    const response = await transition('e1', lone.id, { to: 'done', withSubtasks: true })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ status: 'review' })
  })
})
