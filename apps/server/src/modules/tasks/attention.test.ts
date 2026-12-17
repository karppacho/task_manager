import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import type { TaskAttentionDto, TaskAttentionPage, TaskAttentionSummary, TaskEvent, WsEvent } from '@task-manager/shared/model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { attachments, messages, notifications, sessions, taskAttention, taskCoexecutors, taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { ChatService } from '../chats/service'
import { loadActors } from '../rights/actor'
import { attentionRecipients, recordTaskAttention } from './attention'
import * as attention from './attention'
import { EventLog } from './events'
import { loadTasks, lockTask } from './repository'
import { TaskService } from './service'
import * as repository from './repository'

describe('personal attention recipients', () => {
  const task = { authorId: 'author', responsibleId: 'responsible', coexecutorIds: ['co'], observerIds: ['observer', 'author'] }
  it.each(['task_started', 'task_completed', 'task_submitted', 'due_change_requested', 'task_declined'] satisfies TaskEvent[])('%s reaches the author and observers only', (type) => {
    expect(attentionRecipients(type, task, 'responsible')).toEqual(['author', 'observer'])
  })
  it('excludes the actor, deduplicates roles and handles future return separately', () => {
    expect(attentionRecipients('task_returned', task, 'author')).toEqual(['responsible', 'observer'])
    expect(attentionRecipients('task_commented', task, 'co')).toEqual(['author', 'responsible', 'observer'])
  })
  it.each(['task_created', 'task_updated', 'task_pinged', 'task_overdue', 'observers_changed', 'checklist_item_added', 'attachment_added'])('%s creates no attention', (type) => {
    expect(attentionRecipients(type, task, null)).toEqual([])
  })
})

describe.skipIf(!TEST_DATABASE_URL)('personal task attention API', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const sockets: EventEmitter[] = []
  const db = () => testDb.db
  const ids = () => company.ids
  const page = async (who: Person, taskId?: string, query = '') => {
    const result = await company.call(who, 'GET', `/api/tasks/${taskId ? `${taskId}/` : ''}attention${query}`)
    expect(result.statusCode, result.body).toBe(200)
    return result.json<TaskAttentionPage>()
  }
  const ack = (who: Person, eventIds: string[]) => company.call(who, 'POST', '/api/tasks/attention/ack', { eventIds })
  const summary = async (who: Person) => {
    const result = await company.call(who, 'GET', '/api/tasks/attention/summary')
    expect(result.statusCode, result.body).toBe(200)
    return result.json<TaskAttentionSummary>()
  }
  const transition = (who: Person, taskId: string, to: string) => company.call(who, 'POST', `/api/tasks/${taskId}/transition`, { to })
  const observe = (taskId: string, userIds: string[]) => company.call('o', 'PUT', `/api/tasks/${taskId}/observers`, { userIds })
  async function seed(extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [task] = await db().insert(tasks).values({ title: `Attention ${randomUUID()}`, authorId: ids().m1, responsibleId: ids().e1, dueDate: '2099-01-15', ...extra }).returning()
    return task!
  }
  async function actor(who: Person) { return (await loadActors(db(), [ids()[who]])).get(ids()[who])! }
  function gate() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return { promise, release }
  }
  async function reached(promise: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Expected transaction gate was not reached')), 3000) })])
    } finally { clearTimeout(timer) }
  }
  /** Pauses retry propagation only AFTER the failed transaction released every lock. */
  function pauseAfterLockRollback(rolledBack: ReturnType<typeof gate>, retry: ReturnType<typeof gate>) {
    const original = db().transaction.bind(db())
    type Transaction = Parameters<Parameters<typeof original>[0]>[0]
    let first = true
    return vi.spyOn(db(), 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof original>[1]): Promise<T> => {
      try { return await original(action, config) } catch (error) {
        const pg = error as { code?: string; cause?: { code?: string } }
        if (first && (pg.cause?.code ?? pg.code) === '55P03') {
          first = false
          rolledBack.release()
          await retry.promise
        }
        throw error
      }
    })
  }
  async function emit(taskId: string, type: TaskEvent, payload: Record<string, unknown> = {}) {
    return db().transaction(async (tx) => {
      await lockTask(tx, taskId)
      const [task] = await loadTasks(tx, eq(tasks.id, taskId))
      return new EventLog(tx, await actor('e1')).record(task!, type, payload)
    })
  }
  function socket(who: Person, sessionId: string) {
    const received: WsEvent[] = []
    const fake = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0,
      send(frame: string) { received.push(JSON.parse(frame) as WsEvent) },
      ping() {}, terminate() {}, close() { fake.emit('close') },
    })
    liveHub.add(fake as unknown as WebSocket, { id: ids()[who], role: 'member', isAdmin: false, protocol: 2, sessionId })
    sockets.push(fake)
    return received
  }
  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: db() })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)
  afterEach(() => {
    vi.restoreAllMocks()
    for (const fake of sockets.splice(0)) fake.emit('close')
  })
  afterAll(async () => { await app?.close(); await testDb?.drop() }, 60_000)

  it('keeps attention, notification reads and responsible first view independent', async () => {
    const task = await seed()
    await observe(task.id, [ids().e3])
    expect((await transition('e1', task.id, 'in_progress')).statusCode).toBe(200)
    const first = (await page('m1', task.id)).items
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ type: 'task_started', actorId: ids().e1, seenAt: null })
    expect((await page('e1', task.id)).items).toEqual([])
    expect((await page('o', task.id)).items).toEqual([])
    expect((await page('adm', task.id)).items).toEqual([])
    const [notice] = await db().select().from(notifications).where(and(eq(notifications.taskId, task.id), eq(notifications.userId, ids().m1)))
    expect(notice!.readAt).toBeNull()
    expect((await company.call('m1', 'POST', '/api/notifications/read', { ids: [notice!.id] })).statusCode).toBe(204)
    expect((await page('m1', task.id)).items.map((item) => item.id)).toEqual(first.map((item) => item.id))
    expect((await ack('m1', [first[0]!.id])).json()).toEqual({ eventIds: [first[0]!.id] })
    const [observerNotice] = await db().select().from(notifications).where(and(eq(notifications.taskId, task.id), eq(notifications.userId, ids().e3)))
    const observed = (await page('e3', task.id)).items
    await ack('e3', observed.map((event) => event.id))
    expect((await db().select().from(notifications).where(eq(notifications.id, observerNotice!.id)))[0]!.readAt).toBeNull()
    expect((await db().select().from(tasks).where(eq(tasks.id, task.id)))[0]!.seenAt).toBeNull()
    const newTask = await seed()
    const comment = await new ChatService(db()).post(await actor('m1'), newTask.id, { body: 'Начальная инструкция' })
    expect((await company.call('e1', 'POST', `/api/tasks/${newTask.id}/seen`)).statusCode).toBe(204)
    expect((await page('e1', newTask.id)).items).toMatchObject([{ payload: { messageId: comment.id } }])
  })

  it('acknowledges only shown IDs while a newer event arrives and never acknowledges another user', async () => {
    const task = await seed()
    await observe(task.id, [ids().e3])
    await transition('e1', task.id, 'in_progress')
    const shown = (await page('m1', task.id)).items[0]!
    const requested = await company.call('e1', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-16', reason: 'Нужно дополнительное время' })
    expect(requested.statusCode, requested.body).toBe(201)
    const all = (await page('m1', task.id)).items
    expect(all).toHaveLength(2)
    expect((await ack('e2', [shown.id])).json()).toEqual({ eventIds: [] })
    expect((await ack('m1', [shown.id, shown.id, randomUUID()])).json()).toEqual({ eventIds: [shown.id] })
    expect((await page('m1', task.id)).items.map((event) => event.id)).toEqual(all.filter((event) => event.id !== shown.id).map((event) => event.id))
    expect((await page('e3', task.id)).items).toHaveLength(2)
    expect((await ack('m1', [shown.id])).json()).toEqual({ eventIds: [] })
  })

  it('invalidates both sessions of the same user after ACK without exposing event or task payload', async () => {
    const task = await seed()
    const token = randomBytes(32).toString('base64url')
    const [otherSession] = await db().insert(sessions).values({ userId: ids().m1, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60_000) }).returning()
    const first = socket('m1', 'first-session')
    const second = socket('m1', otherSession!.id)
    const stranger = socket('e3', 'stranger-session')
    await transition('e1', task.id, 'in_progress')
    expect(first.filter((event) => event.type === 'task.attention.changed')).toEqual([{ type: 'task.attention.changed' }])
    expect(second.filter((event) => event.type === 'task.attention.changed')).toEqual([{ type: 'task.attention.changed' }])
    first.length = 0; second.length = 0; stranger.length = 0
    const items = (await page('m1', task.id)).items
    const response = await app.inject({ method: 'POST', url: '/api/tasks/attention/ack', cookies: { tm_session: token }, payload: { eventIds: items.map((event) => event.id) } })
    expect(response.statusCode, response.body).toBe(200)
    expect(first).toEqual([{ type: 'task.attention.changed' }])
    expect(second).toEqual([{ type: 'task.attention.changed' }])
    expect(stranger).toEqual([])
    expect((await page('m1', task.id)).items).toEqual([])
  })

  it('projects hidden relatives and revokes old observer read/ACK without erasing saved notifications', async () => {
    const parent = await seed({ title: 'Secret parent' })
    const child = await seed({ parentId: parent.id })
    const sibling = await seed({ parentId: parent.id })
    await observe(child.id, [ids().e3])
    await emit(child.id, 'task_completed', { byParent: { id: parent.id, title: parent.title } })
    const visible = (await page('e3', child.id)).items
    expect(visible).toHaveLength(1)
    expect(visible[0]!.payload).toEqual({})
    expect(JSON.stringify(await summary('e3'))).not.toContain(parent.id)
    expect((await company.call('e3', 'GET', `/api/tasks/${sibling.id}/attention`)).statusCode).toBe(404)
    const saved = await db().select().from(notifications).where(and(eq(notifications.taskId, child.id), eq(notifications.userId, ids().e3)))
    await observe(child.id, [])
    const afterRemoval = await db().select().from(notifications).where(inArray(notifications.id, saved.map((notice) => notice.id)))
    expect(afterRemoval).toEqual(saved)
    expect((await company.call('e3', 'GET', `/api/tasks/${child.id}/attention`)).statusCode).toBe(404)
    expect((await page('e3')).items.some((event) => event.taskId === child.id)).toBe(false)
    expect((await summary('e3')).tasks.some((task) => task.taskId === child.id)).toBe(false)
    expect((await ack('e3', visible.map((event) => event.id))).json()).toEqual({ eventIds: [] })
    const stillSaved = await db().select().from(taskAttention).where(and(eq(taskAttention.userId, ids().e3), eq(taskAttention.eventId, visible[0]!.id)))
    expect(stillSaved[0]!.seenAt).toBeNull()
    await new ChatService(db()).post(await actor('e1'), child.id, { body: 'После отзыва' })
    expect(await db().select().from(taskAttention).where(eq(taskAttention.userId, ids().e3))).toContainEqual(stillSaved[0])
    expect((await db().select().from(taskAttention).where(and(eq(taskAttention.userId, ids().e3), inArray(taskAttention.eventId,
      db().select({ id: taskEvents.id }).from(taskEvents).where(eq(taskEvents.taskId, child.id))))))).toHaveLength(1)
  })

  it('does not backfill a new observer or replay old task history into notifications', async () => {
    const task = await seed()
    await emit(task.id, 'task_started')
    const notices = await db().select().from(notifications).where(eq(notifications.taskId, task.id))
    await observe(task.id, [ids().e3])
    expect((await page('e3', task.id)).items).toEqual([])
    await new ChatService(db()).post(await actor('e1'), task.id, { body: 'Новый обычный комментарий без вопроса' })
    expect((await page('e3', task.id)).items).toHaveLength(1)
    expect((await page('e3', task.id)).items[0]!.type).toBe('task_commented')
    expect((await db().select().from(notifications).where(inArray(notifications.id, notices.map((notice) => notice.id))))).toEqual(notices)
  })

  it('uses immutable comment references without duplicate notices or copied body/files and keeps edits/deletes neutral', async () => {
    const task = await seed()
    await observe(task.id, [ids().e3])
    await db().insert(taskCoexecutors).values({ taskId: task.id, userId: ids().e2 })
    const [file] = await db().insert(attachments).values({ uploadedBy: ids().e1, chatKey: task.id, fileName: 'private.txt', sizeBytes: 1, mime: 'text/plain', storageKey: `attention/${randomUUID()}` }).returning()
    const chat = new ChatService(db())
    const message = await chat.post(await actor('e1'), task.id, { body: 'Секретный текст без вопросительного знака', attachmentIds: [file!.id] })
    const events = await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_commented')))
    expect(events).toHaveLength(1)
    expect(events[0]!.payload).toEqual({ messageId: message.id })
    const recipients = await db().select().from(taskAttention).where(eq(taskAttention.eventId, events[0]!.id))
    expect(recipients.map((row) => row.userId).sort()).toEqual([ids().m1, ids().e2, ids().e3].sort())
    const notices = await db().select().from(notifications).where(eq(notifications.taskId, task.id))
    expect(notices.filter((notice) => notice.payload.messageId === message.id)).toHaveLength(1)
    expect(notices.some((notice) => notice.event === 'task_commented')).toBe(false)
    await chat.edit(await actor('e1'), message.id, { body: 'Изменённый текст' })
    await chat.remove(await actor('e1'), message.id)
    expect(await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_commented')))).toEqual(events)
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, events[0]!.id))).toEqual(recipients)
  })

  it('rolls back the event, attention and linked comment files together when recording fails', async () => {
    const task = await seed()
    const original = attention.recordTaskAttention
    const failing = vi.spyOn(attention, 'recordTaskAttention').mockImplementation(async (...args) => {
      await original(...args)
      throw new Error('forced attention rollback')
    })
    const live = vi.spyOn(liveHub, 'publish')
    await expect(new TaskService(db()).transition(await actor('e1'), task.id, { to: 'in_progress' })).rejects.toThrow('forced attention rollback')
    expect((await db().select().from(tasks).where(eq(tasks.id, task.id)))[0]!.status).toBe('new')
    const [file] = await db().insert(attachments).values({ uploadedBy: ids().e1, chatKey: task.id, fileName: 'rollback.txt', sizeBytes: 1, mime: 'text/plain', storageKey: `attention/${randomUUID()}` }).returning()
    await expect(new ChatService(db()).post(await actor('e1'), task.id, { body: 'Откат вместе с файлом', attachmentIds: [file!.id] })).rejects.toThrow('forced attention rollback')
    expect(await db().select().from(messages).where(eq(messages.taskId, task.id))).toEqual([])
    expect(await db().select().from(taskEvents).where(eq(taskEvents.taskId, task.id))).toEqual([])
    expect((await db().select().from(attachments).where(eq(attachments.id, file!.id)))[0]!.messageId).toBeNull()
    expect(live).not.toHaveBeenCalled()
    failing.mockRestore()
  })

  it('deduplicates an event replay without resetting its seenAt or sending notices', async () => {
    const task = await seed()
    const id = await emit(task.id, 'task_started')
    await ack('m1', [id])
    const before = await db().select().from(taskAttention).where(eq(taskAttention.eventId, id))
    const [event] = await db().select().from(taskEvents).where(eq(taskEvents.id, id))
    const [current] = await loadTasks(db(), eq(tasks.id, task.id))
    expect(await recordTaskAttention(db(), event!, current!)).toEqual([])
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, id))).toEqual(before)
  })

  it('serializes an attention snapshot with observer revocation and closes subsequent reads and ACK', async () => {
    const task = await seed()
    await observe(task.id, [ids().e3])
    const eventId = await emit(task.id, 'task_started')
    const original = TaskService.prototype.projectHistory
    let release!: () => void
    let entered!: () => void
    const holdProjection = new Promise<void>((resolve) => { release = resolve })
    const selected = new Promise<void>((resolve) => { entered = resolve })
    let once = true
    vi.spyOn(TaskService.prototype, 'projectHistory').mockImplementation(async function (this: TaskService, ...args) {
      const result = await original.apply(this, args)
      if (once && args[0].id === ids().e3 && args[1] === task.id) {
        once = false
        entered()
        await holdProjection
      }
      return result
    })
    const reading = page('e3', task.id)
    await selected
    const rolledBack = gate(), retry = gate()
    pauseAfterLockRollback(rolledBack, retry)
    let revoked = false
    const removing = observe(task.id, []).then((response) => { revoked = true; return response })
    try {
      await reached(rolledBack.promise)
      expect(revoked).toBe(false)
    } finally {
      release()
      expect((await reading).items.map((event) => event.id)).toEqual([eventId])
      retry.release()
      expect((await removing).statusCode).toBe(200)
    }
    expect((await company.call('e3', 'GET', `/api/tasks/${task.id}/attention`)).statusCode).toBe(404)
    expect((await ack('e3', [eventId])).json()).toEqual({ eventIds: [] })
  })

  it.each(['parent', 'child'] as const)('retries the whole ACK after %s participation is revoked, keeping old attention unseen', async (grant) => {
    const parent = await seed()
    const child = await seed({ parentId: parent.id })
    const grantTask = grant === 'parent' ? parent : child
    const attentionTask = grant === 'parent' ? child : parent
    await db().insert(taskCoexecutors).values({ taskId: grantTask.id, userId: ids().e3 })
    const eventId = await emit(attentionTask.id, 'task_started')
    // An old personal attention row remains after its original recipient role changes.
    await db().insert(taskAttention).values({ eventId, userId: ids().e3 })
    expect((await page('e3', attentionTask.id)).items.map((event) => event.id)).toEqual([eventId])
    const locked = gate(), writer = gate(), rolledBack = gate(), retry = gate()
    const originalLock = repository.lockTask
    let once = true
    vi.spyOn(repository, 'lockTask').mockImplementation(async (conn, taskId) => {
      await originalLock(conn, taskId)
      if (once && taskId === grantTask.id) { once = false; locked.release(); await writer.promise }
    })
    pauseAfterLockRollback(rolledBack, retry)
    const revoking = company.call('m1', 'PUT', `/api/tasks/${grantTask.id}/coexecutors`, { userIds: [] })
    await reached(locked.promise)
    const acknowledging = ack('e3', [eventId])
    try {
      await reached(rolledBack.promise)
      writer.release()
      const revoked = await revoking
      expect(revoked.statusCode, revoked.body).toBe(200)
      retry.release()
      const result = await acknowledging
      expect(result.statusCode, result.body).toBe(200)
      expect(result.json()).toEqual({ eventIds: [] })
    } finally {
      writer.release(); retry.release()
      await Promise.allSettled([revoking, acknowledging])
    }
    expect((await db().select().from(taskAttention).where(and(eq(taskAttention.eventId, eventId), eq(taskAttention.userId, ids().e3))))[0]!.seenAt).toBeNull()
    expect((await page('e3')).items.some((event) => event.taskId === attentionTask.id)).toBe(false)
    expect((await summary('e3')).tasks.some((task) => task.taskId === attentionTask.id)).toBe(false)
    expect((await company.call('e3', 'GET', `/api/tasks/${attentionTask.id}/attention`)).statusCode).toBe(404)
  })

  it('releases A before retrying a busy B so replaceHot can finish B then A without a deadlock', async () => {
    const suffix = randomUUID().slice(-12)
    const a = await seed({ id: `10000000-0000-4000-8000-${suffix}`, priority: 'hot', responsibleId: ids().e2 })
    const b = await seed({ id: `20000000-0000-4000-8000-${suffix}`, responsibleId: ids().e2 })
    await emit(a.id, 'task_started')
    await emit(b.id, 'task_started')
    const locked = gate(), writer = gate(), rolledBack = gate(), retry = gate()
    const originalLock = repository.lockTask
    let once = true
    vi.spyOn(repository, 'lockTask').mockImplementation(async (conn, taskId) => {
      await originalLock(conn, taskId)
      if (once && taskId === b.id) { once = false; locked.release(); await writer.promise }
    })
    pauseAfterLockRollback(rolledBack, retry)
    const replacing = company.call('m1', 'PATCH', `/api/tasks/${b.id}`, { priority: 'hot', replaceHot: true })
    await reached(locked.promise)
    const reading = summary('m1')
    try {
      await reached(rolledBack.promise)
      // Attention attempted A then busy B. Its rollback must release A before the writer resumes B -> A.
      writer.release()
      const changed = await replacing
      expect(changed.statusCode, changed.body).toBe(200)
      retry.release()
      const result = await reading
      expect(result.tasks.find((task) => task.taskId === a.id)?.unseenCount).toBe(1)
      expect(result.tasks.find((task) => task.taskId === b.id)?.unseenCount).toBe(1)
    } finally {
      writer.release(); retry.release()
      await Promise.allSettled([replacing, reading])
    }
    const rows = await db().select().from(tasks).where(inArray(tasks.id, [a.id, b.id]))
    expect(rows.find((row) => row.id === a.id)!.priority).toBe('high')
    expect(rows.find((row) => row.id === b.id)!.priority).toBe('hot')
  })

  it('paginates microseconds and tied timestamps without gaps, and counts beyond the first 1000 events', async () => {
    const task = await seed()
    const other = await seed()
    const generated: { id: string; taskId: string }[] = []
    await db().transaction(async (tx) => {
      const rows = await tx.insert(taskEvents).values(Array.from({ length: 1002 }, (_, index) => ({
        taskId: index === 0 ? other.id : task.id, type: 'task_started', actorId: ids().e1,
        at: sql`'2026-11-10T12:00:00.123000Z'::timestamptz + ${index % 3} * interval '1 microsecond'`,
      }))).returning({ id: taskEvents.id, taskId: taskEvents.taskId })
      generated.push(...rows)
      await tx.insert(taskAttention).values(rows.map((event) => ({ userId: ids().m1, eventId: event.id })))
    })
    const collected: TaskAttentionDto[] = []
    let before: string | null = null
    do {
      const result = await page('m1', undefined, `?limit=1000${before ? `&before=${encodeURIComponent(before)}` : ''}`)
      collected.push(...result.items.filter((event) => generated.some((row) => row.id === event.id)))
      before = result.nextCursor
    } while (before)
    expect(collected).toHaveLength(1002)
    expect(new Set(collected.map((event) => event.id)).size).toBe(1002)
    const overview = await summary('m1')
    expect(overview.tasks.find((entry) => entry.taskId === task.id)).toMatchObject({ unseenCount: 1001, latest: { taskId: task.id, type: 'task_started' } })
    expect(overview.tasks.find((entry) => entry.taskId === other.id)?.unseenCount).toBe(1)
    const one = await page('m1', task.id, '?limit=1')
    expect(overview.tasks.find((entry) => entry.taskId === task.id)?.latest.id).toBe(one.items[0]!.id)
  })

  it('requires a session and specific bounded event IDs, with no task/all/timestamp ACK shortcut', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/tasks/attention' })).statusCode).toBe(401)
    for (const payload of [{}, { all: true }, { taskId: randomUUID() }, { before: new Date().toISOString() }, { eventIds: [] }, { eventIds: [randomUUID()], all: true }, { eventIds: Array(1001).fill(randomUUID()) }]) {
      expect((await company.call('m1', 'POST', '/api/tasks/attention/ack', payload)).statusCode).toBe(400)
    }
    expect((await company.call('m1', 'GET', '/api/tasks/attention?limit=1001')).statusCode).toBe(400)
    expect((await company.call('m1', 'GET', '/api/tasks/attention?before=invalid')).statusCode).toBe(400)
  })

  it('cascades attention with a deleted task event without changing another task', async () => {
    const task = await seed()
    const keep = await seed()
    const removed = await emit(task.id, 'task_started')
    const kept = await emit(keep.id, 'task_started')
    await db().delete(tasks).where(eq(tasks.id, task.id))
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, removed))).toEqual([])
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, kept))).toHaveLength(1)
  })
})
