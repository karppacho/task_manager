import { randomBytes } from 'node:crypto'
import { isOtherYear, type DueRequestDto, type Task, type TaskDetailsDto, type WorkspaceDto } from '@task-manager/shared/model'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { liveHub } from '../chats/hub'
import { loadConfig } from '../../config'
import { attachments, checklistItems, messages, notifications, sessions, taskEvents, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

// The fixtures' deadlines are in 2026 while the clock is real: from 2027 on the server writes their year (isOtherYear).
const Y = isOtherYear('2026-06-01') ? ' 2026' : ''

type Who = 'owner' | 'alpha' | 'beta' | 'gamma' | 'delta'
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

// Each test makes a dozen HTTP calls against Postgres; the default 5 s is tight on a busy machine.
describe.skipIf(!TEST_DATABASE_URL)('tasks API', { timeout: 20_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    const people: [Who, 'owner' | 'member'][] = [
      ['owner', 'owner'],
      ['alpha', 'member'],
      ['beta', 'member'],
      ['gamma', 'member'],
      ['delta', 'member'],
    ]
    for (const [who, role] of people) {
      const [user] = await testDb.db
        .insert(users)
        .values({ login: who, firstName: who, lastName: 'Тестов', role, isAdmin: role === 'owner', passwordHash: 'x' })
        .returning()
      const token = randomBytes(32).toString('base64url')
      await testDb.db
        .insert(sessions)
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  // Tests share people, and a person may have only one open hot task: start each test without any.
  beforeEach(async () => {
    await testDb.db.update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
  })

  afterAll(async () => {
    await app?.close()
    // pool.end() resolves before sockets close, so DROP ... WITH (FORCE) may kill a closing client (57P01).
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const call = (who: Who | null, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: who ? { tm_session: tokens[who] } : {} })

  async function create(who: Who, body: Record<string, unknown>): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2099-11-20', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  async function workspaceIds(who: Who): Promise<string[]> {
    const response = await call(who, 'GET', '/api/workspace')
    expect(response.statusCode).toBe(200)
    return response.json<WorkspaceDto>().tasks.map((t) => t.id)
  }

  async function workspaceTask(who: Who, id: string): Promise<Task> {
    const response = await call(who, 'GET', '/api/workspace')
    return response.json<WorkspaceDto>().tasks.find((t) => t.id === id)!
  }

  const transition = (who: Who, id: string, body: object) => call(who, 'POST', `/api/tasks/${id}/transition`, body)
  const acceptResult = async (who: Who, id: string) => {
    const details = (await call(who, 'GET', `/api/tasks/${id}`)).json<TaskDetailsDto>()
    const response = await call(who, 'POST', `/api/tasks/${id}/review`, { action: 'accept', submissionEventId: details.currentSubmission!.eventId })
    expect(response.statusCode, response.body).toBe(200)
    return response.json<Task>()
  }

  const eventsOf = (taskId: string) => testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, taskId))
  const ownerNotices = (taskId: string) =>
    testDb.db.select().from(notifications).where(and(eq(notifications.taskId, taskId), eq(notifications.userId, ids.owner)))

  it('denies an ordinary transition from a stored review task without writes', async () => {
    const task = await create('owner', { responsibleId: ids.alpha, coexecutorIds: [ids.beta] })
    await testDb.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, task.id))
    const beforeEvents = await eventsOf(task.id)
    const beforeNotices = await testDb.db.select().from(notifications).where(eq(notifications.taskId, task.id))
    for (const who of ['alpha', 'beta', 'owner'] as const) {
      const response = await transition(who, task.id, { to: 'done' })
      expect(response.statusCode, response.body).toBe(who === 'alpha' ? 409 : 403)
    }
    expect((await testDb.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]).toMatchObject({ status: 'review', completedAt: null })
    expect(await eventsOf(task.id)).toEqual(beforeEvents)
    expect(await testDb.db.select().from(notifications).where(eq(notifications.taskId, task.id))).toEqual(beforeNotices)
  })

  it('does not close a review child through its parent', async () => {
    const parent = await create('owner', { responsibleId: ids.alpha })
    const child = await create('owner', { responsibleId: ids.alpha, parentId: parent.id })
    await testDb.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, child.id))
    for (const withSubtasks of [undefined, true]) {
      const response = await transition('alpha', parent.id, { to: 'done', withSubtasks, comment: 'Close' })
      expect(response.statusCode, response.body).toBe(400)
      expect(response.json()).toMatchObject({ error: 'subtasks_open' })
    }
    const rows = await testDb.db.select().from(tasks).where(inArray(tasks.id, [parent.id, child.id]))
    expect(rows.find(row => row.id === parent.id)).toMatchObject({ status: 'new', completedAt: null })
    expect(rows.find(row => row.id === child.id)).toMatchObject({ status: 'review', completedAt: null })
  })

  it('denies review reassignment and ordinary edits without writes', async () => {
    const task = await create('alpha', { responsibleId: ids.alpha })
    await testDb.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, task.id))
    const beforeTask = (await testDb.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]
    const beforeEvents = await eventsOf(task.id)
    const beforeNotices = await testDb.db.select().from(notifications).where(eq(notifications.taskId, task.id))
    for (const who of ['alpha', 'owner'] as const) {
      const response = await call(who, 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.beta, title: 'Must not be applied' })
      expect(response.statusCode, response.body).toBe(403)
      expect(response.json()).toMatchObject({ error: 'forbidden' })
      expect((await testDb.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]).toEqual(beforeTask)
      expect(await eventsOf(task.id)).toEqual(beforeEvents)
      expect(await testDb.db.select().from(notifications).where(eq(notifications.taskId, task.id))).toEqual(beforeNotices)
    }
    const edit = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.alpha, title: 'Ordinary edit' })
    expect(edit.statusCode, edit.body).toBe(403)
    expect((await testDb.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]).toEqual(beforeTask)
  })

  it('requires a session', async () => {
    expect((await call(null, 'GET', '/api/workspace')).statusCode).toBe(401)
    const response = await call(null, 'POST', '/api/tasks', { title: 'x', responsibleId: ids.alpha, dueDate: '2026-11-20' })
    expect(response.statusCode).toBe(401)
    expect(response.json()).toMatchObject({ error: 'unauthorized' })
  })

  it('returns the directory and me in the workspace', async () => {
    const response = await call('alpha', 'GET', '/api/workspace')
    const body = response.json<WorkspaceDto>()
    expect(body.me).toMatchObject({ id: ids.alpha, login: 'alpha', role: 'member', disabled: false })
    expect(body.users).toHaveLength(5)
    expect(body.positions.length).toBeGreaterThan(0)
    expect(body.units.length).toBeGreaterThan(0)
  })

  describe('visibility', () => {
    let shared: Task
    let sub: Task
    let privateTask: Task
    let ownerTask: Task

    beforeAll(async () => {
      shared = await create('alpha', { responsibleId: ids.beta })
      sub = await create('beta', { responsibleId: ids.gamma, parentId: shared.id })
      privateTask = await create('alpha', { responsibleId: ids.alpha })
      ownerTask = await create('owner', { responsibleId: ids.delta })
    })

    it('shows each viewer exactly what canSee allows', async () => {
      const all = [shared.id, sub.id, privateTask.id, ownerTask.id]
      const seen = async (who: Who) => (await workspaceIds(who)).filter((id) => all.includes(id)).sort()
      expect(await seen('owner')).toEqual([...all].sort())
      expect(await seen('alpha')).toEqual([shared.id, sub.id, privateTask.id].sort())
      expect(await seen('beta')).toEqual([shared.id, sub.id].sort())
      // Subtask participant sees the parent too.
      expect(await seen('gamma')).toEqual([shared.id, sub.id].sort())
      expect(await seen('delta')).toEqual([ownerTask.id])
    })

    it('answers 404 for tasks the viewer cannot see, on every task route', async () => {
      for (const [method, url, body] of [
        ['GET', `/api/tasks/${shared.id}`, undefined],
        ['PATCH', `/api/tasks/${shared.id}`, { title: 'чужое' }],
        ['POST', `/api/tasks/${shared.id}/transition`, { to: 'in_progress' }],
        ['PUT', `/api/tasks/${shared.id}/coexecutors`, { userIds: [] }],
        ['POST', `/api/tasks/${shared.id}/checklist`, { text: 'пункт' }],
        ['POST', `/api/tasks/${shared.id}/due-requests`, { dueDate: '2026-12-01', reason: 'нужно' }],
        ['POST', '/api/tasks', { title: 'под', responsibleId: ids.delta, dueDate: '2026-11-20', parentId: shared.id }],
      ] as const) {
        const response = await call('delta', method, url, body)
        expect(response.statusCode, `${method} ${url}`).toBe(404)
        expect(response.json()).toMatchObject({ error: 'not_found' })
      }
      expect((await call('alpha', 'GET', '/api/tasks/not-a-uuid')).statusCode).toBe(404)
      expect((await call('alpha', 'GET', `/api/tasks/${ownerTask.id}`)).statusCode).toBe(404)
    })

    it('returns details with parent, visible subtasks and allowed actions', async () => {
      const parent = (await call('gamma', 'GET', `/api/tasks/${shared.id}`)).json<TaskDetailsDto>()
      expect(parent.task.id).toBe(shared.id)
      expect(parent.subtasks.map((s) => s.id)).toEqual([sub.id])
      expect(parent.allowedActions).toMatchObject({ complete: false, edit: false, comment: true })

      const child = (await call('gamma', 'GET', `/api/tasks/${sub.id}`)).json<TaskDetailsDto>()
      expect(child.parent?.id).toBe(shared.id)
      expect(child.allowedActions).toMatchObject({ start: true, complete: true, addSubtask: false })

      const asResponsible = (await call('beta', 'GET', `/api/tasks/${shared.id}`)).json<TaskDetailsDto>()
      expect(asResponsible.allowedActions).toMatchObject({ complete: true, edit: false, addSubtask: true, requestDueChange: true })
      expect(asResponsible.events.map((e) => e.type)).toEqual(['task_created'])
    })
  })

  describe('creating', () => {
    it('lets a director assign anyone but the owner', async () => {
      const response = await call('alpha', 'POST', '/api/tasks', { title: 'Шефу', responsibleId: ids.owner, dueDate: '2026-11-20' })
      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject({ error: 'forbidden' })
      const own = await create('alpha', { responsibleId: ids.alpha, dueTime: '15:30', startDate: '2026-11-01' })
      expect(own).toMatchObject({ authorId: ids.alpha, status: 'new', priority: 'medium', dueTime: '15:30', startDate: '2026-11-01' })
      await create('owner', { responsibleId: ids.owner })
    })

    it('validates the responsible and coexecutors', async () => {
      const unknown = await call('alpha', 'POST', '/api/tasks', { title: 'x', responsibleId: 'nobody', dueDate: '2026-11-20' })
      expect(unknown.statusCode).toBe(400)
      const self = await call('alpha', 'POST', '/api/tasks', {
        title: 'x', responsibleId: ids.beta, coexecutorIds: [ids.beta], dueDate: '2026-11-20',
      })
      expect(self.statusCode).toBe(400)
      const ghost = await call('alpha', 'POST', '/api/tasks', {
        title: 'x', responsibleId: ids.beta, coexecutorIds: ['00000000-0000-4000-8000-000000000000'], dueDate: '2026-11-20',
      })
      expect(ghost.statusCode).toBe(400)
      const bad = await call('alpha', 'POST', '/api/tasks', { title: '', responsibleId: ids.beta, dueDate: '2026-13-01' })
      expect(bad.statusCode).toBe(400)
      expect(bad.json()).toMatchObject({ error: 'validation' })
    })

    it('creates a task and a subtask with checklist items in the given order, and a task without them as before', async () => {
      const itemsOf = async (taskId: string) =>
        (await testDb.db.select().from(checklistItems).where(eq(checklistItems.taskId, taskId))).sort((a, b) => a.sort - b.sort)

      const plain = await create('alpha', { responsibleId: ids.beta })
      expect(await itemsOf(plain.id)).toEqual([])
      const empty = await create('alpha', { responsibleId: ids.beta, checklist: [] })
      expect(await itemsOf(empty.id)).toEqual([])

      const task = await create('alpha', { responsibleId: ids.beta, checklist: ['  Купить  ', 'Проверить', 'Записать'] })
      expect((await itemsOf(task.id)).map((i) => [i.text, i.sort, i.done])).toEqual([
        ['Купить', 1, false],
        ['Проверить', 2, false],
        ['Записать', 3, false],
      ])
      expect(task.checklist).toEqual({ done: 0, total: 3 })
      // The history only has task_created, no event per item.
      const types = (await eventsOf(task.id)).map((e) => e.type)
      expect(types).toContain('task_created')
      expect(types).not.toContain('checklist_item_added')
      // The next item added later goes after them.
      const added = await call('alpha', 'POST', `/api/tasks/${task.id}/checklist`, { text: 'Ещё' })
      expect(added.json()).toMatchObject({ text: 'Ещё', sort: 4 })

      const sub = await create('beta', { responsibleId: ids.delta, parentId: task.id, checklist: ['Раз', 'Два'] })
      expect((await itemsOf(sub.id)).map((i) => i.text)).toEqual(['Раз', 'Два'])

      // A rejected item creates nothing.
      const before = (await workspaceIds('alpha')).length
      for (const checklist of [['ok', '   '], ['x'.repeat(501)], Array.from({ length: 51 }, (_, i) => `п${i}`)]) {
        const bad = await call('alpha', 'POST', '/api/tasks', { title: 'x', responsibleId: ids.beta, dueDate: '2026-11-20', checklist })
        expect(bad.statusCode).toBe(400)
      }
      expect((await workspaceIds('alpha')).length).toBe(before)
    })

    it('creates subtasks by the responsible, one level deep, not under a done task', async () => {
      const parent = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      const sub = await create('beta', { responsibleId: ids.delta, parentId: parent.id })
      expect(sub).toMatchObject({ parentId: parent.id, authorId: ids.beta, responsibleId: ids.delta })

      // A coexecutor of the parent cannot add subtasks.
      const byCoexecutor = await call('gamma', 'POST', '/api/tasks', {
        title: 'под', responsibleId: ids.gamma, dueDate: '2026-11-20', parentId: parent.id,
      })
      expect(byCoexecutor.statusCode).toBe(403)

      const nested = await call('delta', 'POST', '/api/tasks', {
        title: 'под-под', responsibleId: ids.delta, dueDate: '2026-11-20', parentId: sub.id,
      })
      expect(nested.statusCode).toBe(400)

      // Nobody assigns a subtask to the owner unless they are the owner.
      const toOwner = await call('beta', 'POST', '/api/tasks', {
        title: 'под', responsibleId: ids.owner, dueDate: '2026-11-20', parentId: parent.id,
      })
      expect(toOwner.statusCode).toBe(403)

      // Completion cannot bypass an open subtask; cancellation retains the established cascade.
      expect((await transition('beta', parent.id, { to: 'done' })).statusCode).toBe(400)
      expect((await transition('alpha', parent.id, { to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
      const underDone = await call('beta', 'POST', '/api/tasks', {
        title: 'под', responsibleId: ids.beta, dueDate: '2026-11-20', parentId: parent.id,
      })
      expect(underDone.statusCode).toBe(400)
    })

    describe('with subtasks', () => {
      const itemsOf = async (taskId: string) =>
        (await testDb.db.select().from(checklistItems).where(eq(checklistItems.taskId, taskId)))
          .sort((a, b) => a.sort - b.sort)
          .map((item) => item.text)
      const noticesFor = (who: Who, taskIds: string[]) =>
        testDb.db.select().from(notifications).where(and(eq(notifications.userId, ids[who]), inArray(notifications.taskId, taskIds)))
      const subtasksOf = async (who: Who, taskId: string) => (await call(who, 'GET', `/api/tasks/${taskId}`)).json<TaskDetailsDto>().subtasks
      /** Rows in the tables a creation writes to: a refused one must leave all of them as they were. */
      const rowCounts = async () => ({
        tasks: (await testDb.db.select({ id: tasks.id }).from(tasks)).length,
        events: (await testDb.db.select({ id: taskEvents.id }).from(taskEvents)).length,
        items: (await testDb.db.select({ id: checklistItems.id }).from(checklistItems)).length,
        notices: (await testDb.db.select({ id: notifications.id }).from(notifications)).length,
      })

      it('makes the task and its subtasks in one request, each subtask with its own responsible, due date and checklist', async () => {
        const response = await call('alpha', 'POST', '/api/tasks', {
          title: 'Отчёт', responsibleId: ids.beta, dueDate: '2026-11-20', priority: 'high', checklist: ['Итог'],
          subtasks: [
            { title: 'Собрать цифры', responsibleId: ids.gamma, dueDate: '2026-11-12', dueTime: '10:30', checklist: ['  Склад ', 'Касса', 'Сервис'] },
            { title: 'Сверстать', responsibleId: ids.delta, dueDate: '2026-11-18' },
            { title: 'Свериться', responsibleId: ids.alpha, dueDate: '2026-11-19', checklist: [] },
          ],
        })
        expect(response.statusCode, response.body).toBe(201)
        // The answer is the task itself, which already counts its subtasks.
        const task = response.json<Task>()
        expect(task).toMatchObject({
          parentId: null, authorId: ids.alpha, responsibleId: ids.beta, priority: 'high', subtasks: { done: 0, total: 3 }, checklist: { done: 0, total: 1 },
        })
        expect(await itemsOf(task.id)).toEqual(['Итог'])

        const subtasks = await subtasksOf('alpha', task.id)
        expect(subtasks.map((s) => s.title)).toEqual(['Собрать цифры', 'Сверстать', 'Свериться'])
        expect(subtasks[0]).toMatchObject({
          parentId: task.id, authorId: ids.alpha, responsibleId: ids.gamma, status: 'new', priority: 'medium', description: '', coexecutorIds: [],
          requiresDocument: false, dueDate: '2026-11-12', dueTime: '10:30', checklist: { done: 0, total: 3 },
        })
        expect(await itemsOf(subtasks[0]!.id)).toEqual(['Склад', 'Касса', 'Сервис'])
        expect(subtasks[1]).toMatchObject({ parentId: task.id, responsibleId: ids.delta, dueDate: '2026-11-18', dueTime: null, checklist: { done: 0, total: 0 } })
        expect(subtasks[2]).toMatchObject({ parentId: task.id, responsibleId: ids.alpha, dueDate: '2026-11-19' })
        expect(await itemsOf(subtasks[1]!.id)).toEqual([])
        expect(await itemsOf(subtasks[2]!.id)).toEqual([])

        // The history of a subtask is its own «создана», without a line per checklist item.
        const events = await eventsOf(subtasks[0]!.id)
        expect(events.map((e) => e.type)).toEqual(['task_created'])
        expect(events[0]!.payload).toMatchObject({ parentId: task.id, responsibleId: ids.gamma, priority: 'medium', dueDate: '2026-11-12', dueTime: '10:30' })

        // Whoever has a subtask sees it and its task; whoever has nothing in them sees neither.
        expect(await workspaceIds('gamma')).toEqual(expect.arrayContaining([task.id, subtasks[0]!.id]))
        expect(await workspaceIds('gamma')).not.toContain(subtasks[1]!.id)
        expect(await workspaceIds('delta')).toEqual(expect.arrayContaining([task.id, subtasks[1]!.id]))
      })

      it('tells the assignee of each subtask «Новая подзадача» and the author nothing', async () => {
        const task = await create('alpha', {
          responsibleId: ids.beta,
          subtasks: [
            { title: 'Раз', responsibleId: ids.gamma, dueDate: '2026-11-12' },
            { title: 'Два', responsibleId: ids.delta, dueDate: '2026-11-13', dueTime: '09:00' },
            { title: 'Своя', responsibleId: ids.alpha, dueDate: '2026-11-14' },
          ],
        })
        const subtasks = await subtasksOf('alpha', task.id)
        const family = [task.id, ...subtasks.map((s) => s.id)]

        const forGamma = await noticesFor('gamma', family)
        expect(forGamma.map((n) => [n.taskId, n.event, n.payload.title, n.payload.body])).toEqual([
          [subtasks[0]!.id, 'assigned', 'Новая подзадача · alpha Тестов', `«Раз» · срок 12 ноя${Y}`],
        ])
        const forDelta = await noticesFor('delta', family)
        expect(forDelta.map((n) => [n.taskId, n.event, n.payload.title, n.payload.body])).toEqual([
          [subtasks[1]!.id, 'assigned', 'Новая подзадача · alpha Тестов', `«Два» · срок 13 ноя${Y}, 09:00`],
        ])
        // The responsible of the task hears about the task, not about the subtasks of others.
        expect((await noticesFor('beta', family)).map((n) => [n.taskId, n.payload.title])).toEqual([[task.id, 'Новая задача · alpha Тестов']])
        // The author hears nothing, not even about the subtask they gave to themselves.
        expect(await noticesFor('alpha', family)).toEqual([])
      })

      it('makes nothing when a row is refused, and says which row it was', async () => {
        const before = await rowCounts()
        const refused = await call('alpha', 'POST', '/api/tasks', {
          title: 'Не создастся', responsibleId: ids.beta, dueDate: '2026-11-20', priority: 'hot', checklist: ['Пункт'],
          subtasks: [
            { title: 'Хорошая', responsibleId: ids.gamma, dueDate: '2026-11-12', checklist: ['Раз'] },
            { title: 'Шефу', responsibleId: ids.owner, dueDate: '2026-11-12' },
            { title: 'Тоже хорошая', responsibleId: ids.delta, dueDate: '2026-11-12' },
          ],
        })
        expect(refused.statusCode).toBe(403)
        expect(refused.json()).toEqual({ error: 'forbidden', message: 'Подзадача 2: Задачу можно поставить себе или сотруднику своего уровня и ниже' })
        // Not the task, nor the first row, nor their history, checklists and notifications.
        expect(await rowCounts()).toEqual(before)
        // The hot slot of the responsible is free: the task that took it is not there.
        expect((await create('alpha', { responsibleId: ids.beta, priority: 'hot' })).priority).toBe('hot')
      })

      it('names the row whose responsible is gone or unknown', async () => {
        const [gone] = await testDb.db
          .insert(users)
          .values({ login: 'gone', firstName: 'gone', lastName: 'Тестов', role: 'member', passwordHash: 'x', disabledAt: new Date() })
          .returning()
        try {
          const before = await rowCounts()
          const rows = (third: string) => [
            { title: 'Раз', responsibleId: ids.gamma, dueDate: '2026-11-12' },
            { title: 'Два', responsibleId: ids.delta, dueDate: '2026-11-12' },
            { title: 'Три', responsibleId: third, dueDate: '2026-11-12' },
          ]
          for (const third of [gone!.id, 'nobody', '00000000-0000-4000-8000-000000000000']) {
            const refused = await call('alpha', 'POST', '/api/tasks', {
              title: 'Не создастся', responsibleId: ids.beta, dueDate: '2026-11-20', subtasks: rows(third),
            })
            expect(refused.statusCode, third).toBe(400)
            expect(refused.json(), third).toEqual({ error: 'validation', message: 'Подзадача 3: Ответственный не найден' })
          }
          expect(await rowCounts()).toEqual(before)
        } finally {
          await testDb.db.delete(users).where(eq(users.id, gone!.id))
        }
      })

      it('does not make subtasks of a subtask', async () => {
        const parent = await create('alpha', { responsibleId: ids.beta })
        const before = await rowCounts()
        const refused = await call('alpha', 'POST', '/api/tasks', {
          title: 'Подзадача с подзадачами', responsibleId: ids.gamma, dueDate: '2026-11-20', parentId: parent.id,
          subtasks: [{ title: 'Глубже', responsibleId: ids.delta, dueDate: '2026-11-20' }],
        })
        expect(refused.statusCode).toBe(400)
        expect(refused.json()).toEqual({ error: 'validation', message: 'У подзадачи не бывает своих подзадач' })
        expect(await rowCounts()).toEqual(before)

        // An empty list is no subtasks: a plain subtask.
        const plain = await create('alpha', { responsibleId: ids.gamma, parentId: parent.id, subtasks: [] })
        expect(plain).toMatchObject({ parentId: parent.id, subtasks: { done: 0, total: 0 } })
      })

      it('keeps twenty subtasks in the order given and refuses the twenty-first', async () => {
        const row = (n: number) => ({ title: `Шаг ${n}`, responsibleId: ids.gamma, dueDate: '2026-11-12' })
        const twenty = Array.from({ length: 20 }, (_, i) => row(i + 1))
        const task = await create('alpha', { responsibleId: ids.beta, subtasks: twenty })
        expect(task.subtasks).toEqual({ done: 0, total: 20 })
        expect((await subtasksOf('alpha', task.id)).map((s) => s.title)).toEqual(twenty.map((r) => r.title))

        const before = await rowCounts()
        const tooMany = await call('alpha', 'POST', '/api/tasks', { title: 'x', responsibleId: ids.beta, dueDate: '2026-11-20', subtasks: [...twenty, row(21)] })
        expect(tooMany.statusCode).toBe(400)
        expect(tooMany.json()).toMatchObject({ error: 'validation' })
        expect(await rowCounts()).toEqual(before)
      })

      it('makes every subtask «Средний» without coexecutors or a required document, whatever a row carries, and keeps the hot slot of the task', async () => {
        const task = await create('alpha', {
          responsibleId: ids.beta, priority: 'hot',
          subtasks: [
            { title: 'Тоже горит?', responsibleId: ids.beta, dueDate: '2026-11-12', priority: 'hot', coexecutorIds: [ids.gamma], requiresDocument: true },
          ],
        })
        expect(task.priority).toBe('hot')
        const [sub] = await subtasksOf('alpha', task.id)
        expect(sub).toMatchObject({ priority: 'medium', coexecutorIds: [], requiresDocument: false })
        // The only hot task of the responsible is still the task.
        const second = await call('alpha', 'POST', '/api/tasks', { title: 'Ещё', responsibleId: ids.beta, dueDate: '2026-11-20', priority: 'hot' })
        expect(second.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: task.id })
      })

      it('requires each child to submit and pass acceptance before the responsible submits the parent', async () => {
        const task = await create('alpha', {
          responsibleId: ids.beta, subtasks: [{ title: 'Раз', responsibleId: ids.gamma, dueDate: '2026-11-12', checklist: ['Пункт'] }],
        })
        expect((await transition('beta', task.id, { to: 'done' })).statusCode).toBe(400)
        const [sub] = await subtasksOf('alpha', task.id)
        expect((await transition('alpha', task.id, { to: 'done', withSubtasks: true })).statusCode).toBe(403)
        expect((await transition('gamma', sub!.id, { to: 'done' })).statusCode).toBe(200)
        expect((await transition('beta', task.id, { to: 'done', withSubtasks: true })).statusCode).toBe(400)
        await acceptResult('alpha', sub!.id)
        expect((await transition('beta', task.id, { to: 'done', withSubtasks: true })).json<Task>().status).toBe('review')
        expect((await subtasksOf('alpha', task.id))[0]).toMatchObject({ status: 'done', checklist: { done: 1, total: 1 } })
      })
    })

    it('lets the author set and clear hot on their own task', async () => {
      const task = await create('alpha', { responsibleId: ids.alpha, priority: 'hot' })
      expect(task.priority).toBe('hot')
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { priority: 'low' })).statusCode).toBe(200)
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { priority: 'hot' })).statusCode).toBe(200)
    })

    it('keeps hot from the responsible who is not the author', async () => {
      const task = await create('owner', { responsibleId: ids.alpha })
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { priority: 'hot' })).statusCode).toBe(403)
    })
  })

  describe('hot limit', () => {
    it('keeps one open hot task per responsible', async () => {
      const first = await create('owner', { responsibleId: ids.beta, priority: 'hot' })
      expect(first.priority).toBe('hot')
      expect((await eventsOf(first.id)).map((e) => e.type).sort()).toEqual(['hot_set', 'task_created'])

      const second = await call('owner', 'POST', '/api/tasks', {
        title: 'Ещё', responsibleId: ids.beta, dueDate: '2026-11-20', priority: 'hot',
      })
      expect(second.statusCode).toBe(409)
      expect(second.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: first.id })

      const plain = await create('owner', { responsibleId: ids.beta })
      const raise = await call('owner', 'PATCH', `/api/tasks/${plain.id}`, { priority: 'hot' })
      expect(raise.statusCode).toBe(409)
      expect(raise.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: first.id })

      // After the first one is done, a new hot task is fine.
      expect((await transition('beta', first.id, { to: 'done' })).statusCode).toBe(200)
      await acceptResult('owner', first.id)
      const next = await create('owner', { responsibleId: ids.beta, priority: 'hot' })

      // Reopening the old hot task would make two.
      const reopen = await transition('owner', first.id, { to: 'in_progress', comment: 'доделать' })
      expect(reopen.statusCode).toBe(409)
      expect(reopen.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: next.id })
    })

    describe('replaceHot', () => {
      const priorityOf = async (id: string) => (await testDb.db.select().from(tasks).where(eq(tasks.id, id)))[0]!.priority
      const notified = (taskId: string, who: Who) =>
        testDb.db.select().from(notifications).where(and(eq(notifications.taskId, taskId), eq(notifications.userId, ids[who])))

      it('names the other task in the 409 for someone who sees it', async () => {
        const first = await create('owner', { title: 'Старая горящая', responsibleId: ids.gamma, priority: 'hot' })
        const refused = await call('owner', 'POST', '/api/tasks', {
          title: 'Новая', responsibleId: ids.gamma, dueDate: '2026-11-20', priority: 'hot',
        })
        expect(refused.statusCode).toBe(409)
        expect(refused.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: first.id, conflictingTaskTitle: 'Старая горящая' })
        expect(await priorityOf(first.id)).toBe('hot')
      })

      it('lowers the other hot task on create', async () => {
        const first = await create('owner', { responsibleId: ids.gamma, priority: 'hot' })
        const response = await call('owner', 'POST', '/api/tasks', {
          title: 'Новая', responsibleId: ids.gamma, dueDate: '2026-11-20', priority: 'hot', replaceHot: true,
        })
        expect(response.statusCode, response.body).toBe(201)
        expect(response.json<Task>().priority).toBe('hot')
        expect(await priorityOf(first.id)).toBe('high')
        const event = (await eventsOf(first.id)).find((e) => e.type === 'task_updated')
        expect(event?.payload).toMatchObject({ changes: { priority: { from: 'hot', to: 'high' } }, replacedForTitle: 'Новая' })
        expect((await notified(first.id, 'gamma')).length).toBeGreaterThan(0)
      })

      it('lowers the other hot task when raising a priority', async () => {
        const first = await create('owner', { responsibleId: ids.gamma, priority: 'hot' })
        const plain = await create('owner', { responsibleId: ids.gamma })
        const response = await call('owner', 'PATCH', `/api/tasks/${plain.id}`, { priority: 'hot', replaceHot: true })
        expect(response.statusCode, response.body).toBe(200)
        expect(response.json<Task>().priority).toBe('hot')
        expect(await priorityOf(first.id)).toBe('high')
        expect((await eventsOf(first.id)).map((e) => e.type)).toContain('task_updated')
        expect((await notified(first.id, 'gamma')).length).toBeGreaterThan(0)
      })

      it('handles a reassigned hot task landing on someone with a hot one', async () => {
        const theirs = await create('owner', { responsibleId: ids.delta, priority: 'hot' })
        const moving = await create('owner', { responsibleId: ids.beta, priority: 'hot' })
        const refused = await call('owner', 'PATCH', `/api/tasks/${moving.id}`, { responsibleId: ids.delta })
        expect(refused.statusCode).toBe(409)
        expect(refused.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: theirs.id })
        const response = await call('owner', 'PATCH', `/api/tasks/${moving.id}`, { responsibleId: ids.delta, replaceHot: true })
        expect(response.statusCode, response.body).toBe(200)
        expect(await priorityOf(theirs.id)).toBe('high')
        expect(await priorityOf(moving.id)).toBe('hot')
      })

      it('lets the author replace the flag between their own tasks', async () => {
        const first = await create('alpha', { responsibleId: ids.alpha, priority: 'hot' })
        const second = await create('alpha', { responsibleId: ids.alpha })
        expect((await call('alpha', 'PATCH', `/api/tasks/${second.id}`, { priority: 'hot' })).statusCode).toBe(409)
        const response = await call('alpha', 'PATCH', `/api/tasks/${second.id}`, { priority: 'hot', replaceHot: true })
        expect(response.statusCode, response.body).toBe(200)
        expect(await priorityOf(first.id)).toBe('high')
        expect(await priorityOf(second.id)).toBe('hot')
      })

      it('lets the owner replace a flag set by another author', async () => {
        const first = await create('alpha', { responsibleId: ids.alpha, priority: 'hot' })
        const second = await create('owner', { responsibleId: ids.alpha })
        const response = await call('owner', 'PATCH', `/api/tasks/${second.id}`, { priority: 'hot', replaceHot: true })
        expect(response.statusCode, response.body).toBe(200)
        expect(await priorityOf(first.id)).toBe('high')
        expect(await priorityOf(second.id)).toBe('hot')
      })

      it('refuses a non-owner and changes nothing', async () => {
        const first = await create('owner', { responsibleId: ids.alpha, priority: 'hot' })
        const mine = await create('alpha', { responsibleId: ids.alpha })
        const response = await call('alpha', 'PATCH', `/api/tasks/${mine.id}`, { priority: 'hot', replaceHot: true })
        expect(response.statusCode).toBe(403)
        expect(response.json().message).toContain('постановщик')
        expect(await priorityOf(first.id)).toBe('hot')
        expect(await priorityOf(mine.id)).not.toBe('hot')
      })

      it('does nothing without a conflict', async () => {
        const other = await create('owner', { responsibleId: ids.beta, priority: 'hot' })
        const response = await call('owner', 'POST', '/api/tasks', {
          title: 'Чистая', responsibleId: ids.delta, dueDate: '2026-11-20', priority: 'hot', replaceHot: true,
        })
        expect(response.statusCode, response.body).toBe(201)
        expect(await priorityOf(other.id)).toBe('hot')
      })
    })

    it('turns a concurrent duplicate into 409 via the unique index', async () => {
      const body = { title: 'Гонка', responsibleId: ids.delta, dueDate: '2026-11-20', priority: 'hot' }
      const responses = await Promise.all([1, 2, 3].map(() => call('owner', 'POST', '/api/tasks', body)))
      const codes = responses.map((r) => r.statusCode).sort()
      expect(codes).toEqual([201, 409, 409])
      const winner = responses.find((r) => r.statusCode === 201)!.json<Task>()
      for (const loser of responses.filter((r) => r.statusCode === 409)) {
        expect(loser.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: winner.id })
      }
    })

    it('leaves hot priority and due date to the author and the owner only', async () => {
      const task = await create('owner', { responsibleId: ids.alpha })
      expect((await call('owner', 'PATCH', `/api/tasks/${task.id}`, { priority: 'hot' })).statusCode).toBe(200)
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-31' })).statusCode).toBe(403)
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { priority: 'low' })).statusCode).toBe(403)
      expect((await call('owner', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-31' })).statusCode).toBe(200)
      const own = await create('alpha', { responsibleId: ids.beta, priority: 'low' })
      expect((await call('alpha', 'PATCH', `/api/tasks/${own.id}`, { priority: 'hot' })).statusCode).toBe(200)
      expect((await call('alpha', 'PATCH', `/api/tasks/${own.id}`, { dueDate: '2026-12-31' })).statusCode).toBe(200)
      // Title is still the author's to edit.
      expect((await call('owner', 'PATCH', `/api/tasks/${task.id}`, { title: 'Новое имя' })).statusCode).toBe(200)
      const hotNotices = (await ownerNotices(task.id)).filter((n) => n.payload.event === 'hot_set')
      expect(hotNotices).toHaveLength(0)
    })
  })

  describe('transitions', () => {
    it('runs the lifecycle with document, cancel and reopen rules', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma], requiresDocument: true })

      expect((await transition('gamma', task.id, { to: 'in_progress' })).statusCode).toBe(403)
      const started = await transition('beta', task.id, { to: 'in_progress' })
      expect(started.json<Task>().status).toBe('in_progress')
      expect((await transition('beta', task.id, { to: 'new' })).json()).toMatchObject({ error: 'invalid_transition' })

      const coexecutorDone = await transition('gamma', task.id, { to: 'done' })
      expect(coexecutorDone.statusCode).toBe(403)
      const withoutDocument = await transition('beta', task.id, { to: 'done' })
      expect(withoutDocument.statusCode).toBe(400)
      expect(withoutDocument.json()).toMatchObject({ error: 'document_required' })

      await testDb.db.insert(attachments).values({
        taskId: task.id, storageKey: `doc-${task.id}`, fileName: 'акт.pdf', sizeBytes: 10, mime: 'application/pdf', uploadedBy: ids.beta,
      })
      const done = (await transition('beta', task.id, { to: 'done' })).json<Task>()
      expect(done).toMatchObject({ status: 'review', completedAt: null, cancelled: false, attachmentCount: 1 })
      expect((await acceptResult('alpha', task.id)).completedAt).not.toBeNull()

      expect((await transition('beta', task.id, { to: 'in_progress', comment: 'ещё' })).statusCode).toBe(403)
      const noComment = await transition('alpha', task.id, { to: 'in_progress', comment: '  ' })
      expect(noComment.json()).toMatchObject({ error: 'comment_required' })
      const reopened = (await transition('alpha', task.id, { to: 'in_progress', comment: 'Переделать акт' })).json<Task>()
      expect(reopened).toMatchObject({ status: 'in_progress', completedAt: null, cancelled: false })

      expect((await transition('alpha', task.id, { to: 'done', cancelled: true })).json()).toMatchObject({ error: 'comment_required' })
      expect((await transition('beta', task.id, { to: 'done', cancelled: true, comment: 'не нужно' })).statusCode).toBe(403)
      const cancelled = (await transition('alpha', task.id, { to: 'done', cancelled: true, comment: 'Уже не нужно' })).json<Task>()
      expect(cancelled).toMatchObject({ status: 'done', cancelled: true })
      expect(cancelled.completedAt).not.toBeNull()
      expect((await transition('alpha', task.id, { to: 'done', cancelled: true, comment: 'ещё раз' })).statusCode).toBe(400)

      const details = (await call('alpha', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
      expect(details.events.map((e) => e.type)).toEqual([
        'task_cancelled', 'task_reopened', 'task_completed', 'task_submitted', 'task_started', 'task_created',
      ])
      expect(details.events[1]!.payload).toMatchObject({ from: 'done', to: 'in_progress', comment: 'Переделать акт' })
      expect(details.events[0]!.actorId).toBe(ids.alpha)
      expect(details.allowedActions).toMatchObject({ reopen: true, edit: false, complete: false })

      // Reopen notifies the owner at once; completion and cancel go to the digest; start is silent.
      const notices = await ownerNotices(task.id)
      const byEvent = Object.fromEntries(notices.map((n) => [n.payload.event as string, n]))
      expect(Object.keys(byEvent).sort()).toEqual(['task_cancelled', 'task_completed', 'task_created', 'task_reopened'])
      expect(byEvent.task_reopened).toMatchObject({ event: 'owner_alert', pushMode: 'instant', payload: { actorId: ids.alpha } })
      expect(byEvent.task_reopened!.payload.body).toContain('«Задача»')
      expect(byEvent.task_completed).toMatchObject({ event: 'owner_activity', pushMode: 'digest', payload: { actorId: ids.alpha } })
      expect(byEvent.task_reopened!.dedupeKey).toBe(`owner_alert:${byEvent.task_reopened!.payload.eventId}`)
    })

    it('writes no owner notifications for the owner\'s own actions', async () => {
      const task = await create('owner', { responsibleId: ids.owner })
      await transition('owner', task.id, { to: 'done' })
      await transition('owner', task.id, { to: 'in_progress', comment: 'снова' })
      await call('owner', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-01' })
      expect(await ownerNotices(task.id)).toHaveLength(0)
      expect((await eventsOf(task.id)).map((e) => e.type).sort()).toEqual([
        'due_changed', 'task_completed', 'task_created', 'task_reopened', 'task_submitted',
      ])
    })
  })

  describe('editing', () => {
    it('gates each field and records the changes', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      expect((await call('beta', 'PATCH', `/api/tasks/${task.id}`, { title: 'Моё' })).statusCode).toBe(403)
      // Sending unchanged values is not an edit.
      expect((await call('beta', 'PATCH', `/api/tasks/${task.id}`, { title: task.title })).statusCode).toBe(200)
      expect((await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.owner })).statusCode).toBe(403)

      const updated = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, {
        title: 'Новое', dueDate: '2026-11-25', dueTime: '10:00', priority: 'high',
      })
      expect(updated.statusCode).toBe(200)
      expect(updated.json<Task>()).toMatchObject({ title: 'Новое', dueDate: '2026-11-25', dueTime: '10:00', priority: 'high' })

      const events = await eventsOf(task.id)
      const due = events.find((e) => e.type === 'due_changed')!
      expect(due.payload).toEqual({
        from: { dueDate: '2099-11-20', dueTime: null },
        to: { dueDate: '2026-11-25', dueTime: '10:00' },
      })
      expect(events.find((e) => e.type === 'task_updated')!.payload).toMatchObject({
        changes: { title: { from: 'Задача', to: 'Новое' }, priority: { from: 'medium', to: 'high' } },
      })
      expect((await ownerNotices(task.id)).map((n) => n.payload.event).sort()).toEqual(['due_changed', 'task_created'])
    })

    it('manages coexecutors through the responsible', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      expect(await workspaceIds('gamma')).not.toContain(task.id)

      const added = await call('beta', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [ids.gamma, ids.gamma] })
      expect(added.statusCode).toBe(200)
      expect(added.json<Task>().coexecutorIds).toEqual([ids.gamma])
      // A change of the coexecutors is a change of the task: its time moves; a call that changes nothing leaves it.
      expect(Date.parse(added.json<Task>().updatedAt)).toBeGreaterThan(Date.parse(task.updatedAt))
      const unchanged = await call('beta', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [ids.gamma] })
      expect(unchanged.json<Task>().updatedAt).toBe(added.json<Task>().updatedAt)
      expect(await workspaceIds('gamma')).toContain(task.id)

      expect((await call('gamma', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [] })).statusCode).toBe(403)
      expect((await call('beta', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [ids.beta] })).statusCode).toBe(400)

      const swapped = await call('alpha', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [ids.delta] })
      expect(swapped.json<Task>().coexecutorIds).toEqual([ids.delta])
      const changes = (await eventsOf(task.id)).filter((e) => e.type === 'coexecutors_changed').map((e) => e.payload)
      expect(changes).toContainEqual({ added: [ids.delta], removed: [ids.gamma] })
    })
  })

  describe('due change requests', () => {
    it('lets the responsible ask and the author decide', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      const ask = { dueDate: '2026-12-05', dueTime: '18:00', reason: 'Ждём поставщика' }

      expect((await call('alpha', 'POST', `/api/tasks/${task.id}/due-requests`, ask)).statusCode).toBe(403)
      const created = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, ask)
      expect(created.statusCode).toBe(201)
      const request = created.json<DueRequestDto>()
      expect(request).toMatchObject({ taskId: task.id, requestedBy: ids.beta, newDueDate: '2026-12-05', newDueTime: '18:00', state: 'pending' })

      const again = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, ask)
      expect(again.statusCode).toBe(409)
      expect(again.json()).toMatchObject({ error: 'due_request_pending' })

      const seen = (await call('alpha', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
      expect(seen.pendingDueRequest?.id).toBe(request.id)
      expect(seen.allowedActions.decideDueRequest).toBe(true)

      expect((await call('beta', 'POST', `/api/due-requests/${request.id}/decide`, { approve: true })).statusCode).toBe(403)
      expect((await call('delta', 'POST', `/api/due-requests/${request.id}/decide`, { approve: true })).statusCode).toBe(404)

      const approved = await call('alpha', 'POST', `/api/due-requests/${request.id}/decide`, { approve: true, comment: 'Ок' })
      expect(approved.statusCode).toBe(200)
      const details = approved.json<TaskDetailsDto>()
      expect(details.task).toMatchObject({ dueDate: '2026-12-05', dueTime: '18:00' })
      expect(details.pendingDueRequest).toBeNull()
      expect(details.events.slice(0, 3).map((e) => e.type)).toEqual(['due_change_decided', 'due_changed', 'due_change_requested'])
      expect(details.events[0]!.payload).toMatchObject({ requestId: request.id, approved: true, comment: 'Ок' })

      const twice = await call('alpha', 'POST', `/api/due-requests/${request.id}/decide`, { approve: false })
      expect(twice.statusCode).toBe(409)

      // A rejection leaves the due date alone.
      const second = (await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2027-01-10', reason: 'Праздники' })).json<DueRequestDto>()
      const rejected = (await call('alpha', 'POST', `/api/due-requests/${second.id}/decide`, { approve: false })).json<TaskDetailsDto>()
      expect(rejected.task.dueDate).toBe('2026-12-05')

      const notices = (await ownerNotices(task.id)).map((n) => n.payload.event).sort()
      expect(notices).toEqual(['due_change_requested', 'due_change_requested', 'due_changed', 'task_created'])
    })

    it('does not let anyone ask to move a hot task', async () => {
      const task = await create('owner', { responsibleId: ids.gamma, priority: 'hot' })
      const response = await call('gamma', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2026-12-01', reason: 'никак' })
      expect(response.statusCode).toBe(403)
    })
  })

  describe('checklist and progress', () => {
    it('lets the author and the responsible edit items and counts progress', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      const add = (who: Who, text: string) => call(who, 'POST', `/api/tasks/${task.id}/checklist`, { text })

      const first = (await add('alpha', 'Первый')).json<{ id: string; sort: number }>()
      const second = await add('beta', 'Второй')
      expect(second.statusCode).toBe(201)
      await add('alpha', 'Третий')
      expect((await add('gamma', 'Соисполнитель')).statusCode).toBe(403)

      const ticked = await call('beta', 'PATCH', `/api/checklist/${first.id}`, { done: true })
      expect(ticked.json()).toMatchObject({ id: first.id, done: true, text: 'Первый' })
      expect((await call('gamma', 'PATCH', `/api/checklist/${first.id}`, { done: false })).statusCode).toBe(403)
      expect((await call('delta', 'PATCH', `/api/checklist/${first.id}`, { done: false })).statusCode).toBe(404)

      const sub1 = await create('beta', { responsibleId: ids.beta, parentId: task.id })
      await create('beta', { responsibleId: ids.delta, parentId: task.id })
      await transition('beta', sub1.id, { to: 'done' })

      await testDb.db.insert(messages).values([
        { taskId: task.id, authorId: ids.gamma, body: 'привет' },
        { taskId: task.id, authorId: ids.gamma, body: 'удалено', deletedAt: new Date() },
      ])

      const card = await workspaceTask('alpha', task.id)
      expect(card).toMatchObject({
        checklist: { done: 1, total: 3 },
        subtasks: { done: 1, total: 2 },
        commentCount: 1,
        coexecutorIds: [ids.gamma],
      })

      expect((await call('alpha', 'DELETE', `/api/checklist/${first.id}`)).statusCode).toBe(204)
      expect((await call('alpha', 'DELETE', `/api/checklist/${first.id}`)).statusCode).toBe(404)
      const details = (await call('alpha', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
      expect(details.checklist.map((i) => i.text)).toEqual(['Второй', 'Третий'])
      expect(details.task.checklist).toEqual({ done: 0, total: 2 })
      // The subtask's own participants: delta sees only through its subtask.
      const forDelta = (await call('delta', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
      expect(forDelta.subtasks.map((s) => s.responsibleId)).toEqual([ids.delta])

      const types = (await eventsOf(task.id)).map((e) => e.type)
      expect(types.filter((t) => t.startsWith('checklist_'))).toHaveLength(5)
    })

    it('renames an item and records from what to what', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      const item = (await call('alpha', 'POST', `/api/tasks/${task.id}/checklist`, { text: 'Купить фильтр' })).json<{ id: string }>()

      const renamed = await call('beta', 'PATCH', `/api/checklist/${item.id}`, { text: 'Купить масляный фильтр' })
      expect(renamed.statusCode).toBe(200)
      expect(renamed.json()).toMatchObject({ id: item.id, text: 'Купить масляный фильтр', done: false })
      expect((await call('gamma', 'PATCH', `/api/checklist/${item.id}`, { text: 'Чужое' })).statusCode).toBe(403)
      expect((await call('beta', 'PATCH', `/api/checklist/${item.id}`, { text: '' })).statusCode).toBe(400)

      const updated = (await eventsOf(task.id)).filter((e) => e.type === 'checklist_item_updated')
      expect(updated).toHaveLength(1)
      expect(updated[0]!.payload).toMatchObject({ changes: { text: { from: 'Купить фильтр', to: 'Купить масляный фильтр' } } })
    })
  })

  describe('acceptance', () => {
    const decline = (who: Who, id: string, body: object = { comment: 'Нет времени' }) =>
      call(who, 'POST', `/api/tasks/${id}/decline`, body)
    const seen = (who: Who, id: string) => call(who, 'POST', `/api/tasks/${id}/seen`)

    it('lets only the responsible decline, with a reason, and records it', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      expect((await decline('beta', task.id, {})).statusCode).toBe(400)
      expect((await decline('beta', task.id, { comment: '   ' })).statusCode).toBe(400)
      expect((await decline('alpha', task.id)).statusCode).toBe(403)
      expect((await decline('owner', task.id)).statusCode).toBe(403)
      expect((await decline('gamma', task.id)).statusCode).toBe(403)
      expect((await decline('delta', task.id)).statusCode).toBe(404)

      const response = await decline('beta', task.id, { comment: '  Нет времени  ' })
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json<Task>()).toMatchObject({ status: 'new', declineComment: 'Нет времени' })
      expect(response.json<Task>().declinedAt).not.toBeNull()
      const event = (await eventsOf(task.id)).find((e) => e.type === 'task_declined')
      expect(event).toMatchObject({ actorId: ids.beta, payload: { comment: 'Нет времени' } })

      // Declined once: no second decline, and the responsible can no longer take it.
      expect((await decline('beta', task.id)).statusCode).toBe(400)
      expect((await transition('beta', task.id, { to: 'in_progress' })).statusCode).toBe(403)
    })

    it('does not let a self-assigned task be declined, nor one that is already in work', async () => {
      const own = await create('alpha', { responsibleId: ids.alpha })
      expect((await decline('alpha', own.id)).statusCode).toBe(403)

      const started = await create('alpha', { responsibleId: ids.beta })
      expect((await transition('beta', started.id, { to: 'in_progress' })).statusCode).toBe(200)
      expect((await decline('beta', started.id)).statusCode).toBe(400)
    })

    it('frees the hot slot of a declined task', async () => {
      // Earlier tests may have left a hot task on gamma.
      await testDb.db.update(tasks).set({ status: 'done', completedAt: new Date() }).where(and(eq(tasks.responsibleId, ids.gamma), eq(tasks.priority, 'hot')))
      const hot = await create('owner', { responsibleId: ids.gamma, priority: 'hot' })
      const clash = await call('owner', 'POST', '/api/tasks', { title: 'Ещё', responsibleId: ids.gamma, dueDate: '2026-11-20', priority: 'hot' })
      expect(clash.statusCode).toBe(409)
      expect((await decline('gamma', hot.id)).statusCode).toBe(200)
      const second = await create('owner', { responsibleId: ids.gamma, priority: 'hot' })
      expect(second.priority).toBe('hot')
    })

    it('marks a task seen once, only for the responsible of a task waiting for acceptance', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      expect((await seen('alpha', task.id)).statusCode).toBe(204)
      expect((await seen('gamma', task.id)).statusCode).toBe(204)
      expect((await workspaceTask('beta', task.id)).seenAt).toBeNull()

      expect((await seen('delta', task.id)).statusCode).toBe(404)
      expect((await seen('beta', task.id)).statusCode).toBe(204)
      const first = (await workspaceTask('beta', task.id)).seenAt
      expect(first).not.toBeNull()
      expect((await seen('beta', task.id)).statusCode).toBe(204)
      expect((await workspaceTask('beta', task.id)).seenAt).toBe(first)
    })

    it('publishes a live update for the first «seen» only', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      const connected = vi.spyOn(liveHub, 'connected').mockReturnValue([{ id: ids.beta, role: 'member', isAdmin: false }])
      const spy = vi.spyOn(liveHub, 'publish')
      try {
        const changed = () => spy.mock.calls.filter(([, event]) => event.type === 'task.changed' && event.taskId === task.id).length
        expect((await seen('beta', task.id)).statusCode).toBe(204)
        expect(changed()).toBeGreaterThan(0)
        spy.mockClear()
        expect((await seen('beta', task.id)).statusCode).toBe(204)
        expect((await seen('alpha', task.id)).statusCode).toBe(204)
        expect(changed()).toBe(0)
      } finally {
        spy.mockRestore()
        connected.mockRestore()
      }
    })

    it('sets started_at when taken into work, once, and keeps it after a reopen', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      expect(task.startedAt).toBeNull()
      const started = (await transition('beta', task.id, { to: 'in_progress' })).json<Task>()
      expect(started.startedAt).not.toBeNull()
      await transition('beta', task.id, { to: 'done' })
      await acceptResult('alpha', task.id)
      const reopened = (await transition('alpha', task.id, { to: 'in_progress', comment: 'Доделать' })).json<Task>()
      expect(reopened.startedAt).toBe(started.startedAt)

      const direct = await create('alpha', { responsibleId: ids.beta })
      const done = (await transition('beta', direct.id, { to: 'done' })).json<Task>()
      expect(done.startedAt).not.toBeNull()
    })

    it('resets acceptance when the responsible changes', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      await seen('beta', task.id)
      await transition('beta', task.id, { to: 'in_progress' })
      const reassigned = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.gamma })
      expect(reassigned.json<Task>()).toMatchObject({ responsibleId: ids.gamma, status: 'new', seenAt: null, startedAt: null, declinedAt: null })

      await decline('gamma', task.id)
      const again = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.delta })
      expect(again.json<Task>()).toMatchObject({ responsibleId: ids.delta, declinedAt: null, declineComment: null, seenAt: null })
    })

    it('clears only the decline when the author moves the due date', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      await seen('beta', task.id)
      await decline('beta', task.id)
      const moved = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-25' })
      expect(moved.statusCode, moved.body).toBe(200)
      const after = moved.json<Task>()
      expect(after).toMatchObject({ status: 'new', declinedAt: null, declineComment: null, responsibleId: ids.beta })
      expect(after.seenAt).not.toBeNull()
      // The history still tells that the responsible declined.
      expect((await eventsOf(task.id)).map((e) => e.type)).toContain('task_declined')
      expect((await transition('beta', task.id, { to: 'in_progress' })).statusCode).toBe(200)
    })

    it('keeps the decline in the history when the author cancels a declined task', async () => {
      const task = await create('alpha', { responsibleId: ids.beta })
      await decline('beta', task.id)
      const cancelled = await transition('alpha', task.id, { to: 'done', cancelled: true, comment: 'Не нужно' })
      expect(cancelled.statusCode, cancelled.body).toBe(200)
      expect(cancelled.json<Task>()).toMatchObject({ status: 'done', cancelled: true, declinedAt: null, declineComment: null, startedAt: null })
      expect((await eventsOf(task.id)).map((e) => e.type)).toContain('task_declined')
    })
  })
})
