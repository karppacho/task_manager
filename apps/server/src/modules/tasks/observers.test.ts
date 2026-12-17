import { randomUUID } from 'node:crypto'
import type { MessageDto, Task, TaskDetailsDto, WorkspaceDto, WsEvent } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { attachments, messages, notifications, taskEvents, taskObservers, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { publishTaskChanged, publishToChat } from '../chats/service'
import * as audiences from '../chats/audience'
import * as repository from './repository'
import { Scheduler } from '../notifications/scheduler'
import type { Notifier } from '../notifications/dispatcher'
import { lockStructure } from '../org/locks'
import { loadActors } from '../rights/actor'
import { AttachmentService } from '../attachments/service'
import type { FileStorage } from '../../storage'
import { TaskService } from './service'

describe.skipIf(!TEST_DATABASE_URL)('direct observers API', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const ids = () => company.ids
  const db = () => testDb.db
  const put = (who: Person, taskId: string, userIds: string[]) => company.call(who, 'PUT', `/api/tasks/${taskId}/observers`, { userIds })
  const details = (who: Person, taskId: string) => company.call(who, 'GET', `/api/tasks/${taskId}`)
  const notices = (taskId: string, userId: string) => db().select().from(notifications).where(and(eq(notifications.taskId, taskId), eq(notifications.userId, userId)))

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: db() })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)
  afterEach(() => vi.restoreAllMocks())
  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  async function seed(extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = await db().insert(tasks).values({ title: `Observed ${randomUUID()}`, authorId: ids().m1, responsibleId: ids().e1, dueDate: '2099-01-15', ...extra }).returning()
    return row!
  }

  function transactionGate() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return { promise, release }
  }
  async function reached(promise: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Expected rollback was not reached')), 3000)
      })])
    } finally { clearTimeout(timer) }
  }
  function pauseAfterRollback(rolledBack: ReturnType<typeof transactionGate>, retry: ReturnType<typeof transactionGate>) {
    const original = db().transaction.bind(db())
    type Transaction = Parameters<Parameters<typeof original>[0]>[0]
    let first = true
    vi.spyOn(db(), 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof original>[1]): Promise<T> => {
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

  it('deduplicates, records one atomic event and keeps no-op/CAS semantics', async () => {
    const task = await seed()
    const result = await put('m1', task.id, [ids().e3, ids().e3])
    expect(result.statusCode, result.body).toBe(200)
    const first = result.json<Task>()
    expect(first.observerIds).toEqual([ids().e3])
    expect((await put('m1', task.id, [ids().e3])).json<Task>().updatedAt).toBe(first.updatedAt)
    const events = await db().select().from(taskEvents).where(eq(taskEvents.taskId, task.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'observers_changed', payload: { added: [ids().e3], removed: [] } })
    const actors = await loadActors(db(), [ids().m1])
    await expect(new TaskService(db()).setObservers(actors.get(ids().m1)!, task.id, { userIds: [] }, { expectedUpdatedAt: '2000-01-01T00:00:00Z' })).rejects.toMatchObject({ status: 409 })
    expect((await details('m1', task.id)).json<TaskDetailsDto>().task.observerIds).toEqual([ids().e3])
  })

  it('requires author/real owner, validates only newly added people and rolls back invalid batches', async () => {
    const task = await seed()
    for (const who of ['e1', 'adm'] as const) expect((await put(who, task.id, [])).statusCode).toBe(403)
    await grantPerson(db(), ids().l2, { see_all_tasks: true, edit_tasks: true })
    expect((await put('l2', task.id, [])).statusCode).toBe(403)
    await grantPerson(db(), ids().l2, {})
    for (const target of [ids().d2, ids().x, randomUUID()]) {
      expect((await put('m1', task.id, [ids().e3, target])).statusCode).toBeGreaterThanOrEqual(400)
      expect(await db().select().from(taskObservers).where(eq(taskObservers.taskId, task.id))).toEqual([])
    }
    expect((await put('m1', task.id, Array(21).fill(ids().e3))).statusCode).toBe(400)
    expect((await put('o', task.id, [ids().d2])).statusCode).toBe(200)
    expect((await put('m1', task.id, [ids().d2])).statusCode).toBe(200)
    expect((await put('m1', task.id, [])).statusCode).toBe(200)
    await db().update(tasks).set({ status: 'done', completedAt: new Date() }).where(eq(tasks.id, task.id))
    expect((await put('m1', task.id, [ids().e3])).statusCode).toBe(403)
  })

  it('keeps parent, sibling, child and observer managers hidden across details, lists, search and by-ids', async () => {
    const parent = await seed({ title: 'Hidden parent' })
    const child = await seed({ parentId: parent.id })
    const sibling = await seed({ parentId: parent.id, title: 'Hidden sibling' })
    await put('m1', child.id, [ids().e3])
    await db().insert(messages).values({ taskId: child.id, authorId: ids().e1, body: 'uniquewordobserver' })
    await db().insert(taskEvents).values({ taskId: child.id, actorId: ids().m1, type: 'task_completed', payload: { byParent: { id: parent.id, title: parent.title } } })
    const dto = (await details('e3', child.id)).json<TaskDetailsDto>()
    expect(dto.parent).toBeNull()
    expect(dto.subtasks).toEqual([])
    expect(JSON.stringify(dto)).not.toContain(parent.title)
    for (const who of ['m2', 'd2'] as const) expect((await details(who, child.id)).statusCode).toBe(404)
    for (const hidden of [parent.id, sibling.id]) expect((await details('e3', hidden)).statusCode).toBe(404)
    const workspace = (await company.call('e3', 'GET', '/api/workspace')).json<WorkspaceDto>()
    expect(workspace.tasks.map((t) => t.id)).toContain(child.id)
    expect(workspace.tasks.map((t) => t.id)).not.toContain(parent.id)
    const linked = (await company.call('e3', 'POST', '/api/tasks/by-ids', { ids: [child.id, sibling.id, parent.id] })).json<{ tasks: Task[] }>()
    expect(linked.tasks.map((t) => t.id)).toEqual([child.id])
    expect((await company.call('e3', 'GET', '/api/tasks/search?q=uniquewordobserver')).json()).toMatchObject({ taskIds: [child.id] })
    await put('m1', parent.id, [ids().e3])
    const both = (await details('e3', parent.id)).json<TaskDetailsDto>()
    expect(both.task.subtasks).toEqual({ total: 1, done: 0 })
    expect(both.subtasks.map((sub) => sub.id)).toEqual([child.id])
    await put('m1', child.id, [])
    const directParent = (await details('e3', parent.id)).json<TaskDetailsDto>()
    expect(directParent.subtasks).toEqual([])
    expect(directParent.task.subtasks).toEqual({ total: 0, done: 0 })
    expect((await details('e3', child.id)).statusCode).toBe(404)
  })

  it('lists an old observed subtask in archive without returning its hidden parent', async () => {
    const parent = await seed()
    const child = await seed({ parentId: parent.id })
    await put('m1', child.id, [ids().e3])
    await db().update(tasks).set({ status: 'done', completedAt: new Date('2020-01-01T00:00:00Z') }).where(eq(tasks.id, child.id))
    const archive = (await company.call('e3', 'GET', `/api/tasks/archive?q=${encodeURIComponent(child.title)}`)).json<{ tasks: Task[] }>()
    expect(archive.tasks.map((t) => t.id)).toEqual([child.id])
  })

  it('allows discussion and comment files without execution or task edits; removes all new audience access', async () => {
    const task = await seed()
    await put('m1', task.id, [ids().e3])
    const [file] = await db().insert(attachments).values({ uploadedBy: ids().e3, chatKey: task.id, fileName: 'note.txt', mime: 'text/plain', sizeBytes: 1, storageKey: `test/${randomUUID()}` }).returning()
    const sent = await company.call('e3', 'POST', `/api/chats/${task.id}/messages`, { body: 'Observer comment', attachmentIds: [file!.id] })
    expect(sent.statusCode, sent.body).toBe(201)
    const comment = sent.json<{ id: string }>()
    expect((await company.call('e3', 'GET', `/api/chats/${task.id}/messages`)).statusCode).toBe(200)
    expect((await company.call('e3', 'GET', `/api/tasks/${task.id}/attachments`)).statusCode).toBe(200)
    for (const to of ['in_progress', 'done']) expect((await company.call('e3', 'POST', `/api/tasks/${task.id}/transition`, { to })).statusCode).toBe(403)
    expect((await company.call('e3', 'PATCH', `/api/tasks/${task.id}`, { title: 'Forbidden' })).statusCode).toBe(403)
    expect((await company.call('e3', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [] })).statusCode).toBe(403)
    expect((await put('e3', task.id, [])).statusCode).toBe(403)
    await company.call('m1', 'POST', `/api/chats/${task.id}/messages`, { body: 'Notice for observer' })
    const before = await notices(task.id, ids().e3)
    expect(before.some((notice) => notice.event === 'chat_message')).toBe(true)
    expect(before.filter((notice) => typeof notice.payload.body === 'string' && notice.payload.body.includes('Observer comment'))).toHaveLength(0)
    await put('m1', task.id, [])
    await company.call('m1', 'POST', `/api/chats/${task.id}/messages`, { body: 'After removal' })
    const stableNotice = ({ id, payload, createdAt }: (typeof before)[number]) => ({ id, payload, createdAt })
    expect((await notices(task.id, ids().e3)).map(stableNotice)).toEqual(before.map(stableNotice))
    expect((await details('e3', task.id)).statusCode).toBe(404)
    expect((await company.call('e3', 'GET', `/api/chats/${task.id}/messages`)).statusCode).toBe(404)
    expect((await company.call('e3', 'GET', `/api/attachments/${file!.id}`)).statusCode).toBe(404)
    expect((await company.call('e3', 'PATCH', `/api/messages/${comment.id}`, { body: 'Hidden now' })).statusCode).toBe(404)
  })

  it('publishes projected task data only to current viewers and sends a payload-free resync on removal', async () => {
    const task = await seed()
    await seed({ parentId: task.id })
    await put('m1', task.id, [ids().e3])
    const actors = await loadActors(db(), [ids().m1, ids().e3, ids().m2])
    vi.spyOn(liveHub, 'connected').mockReturnValue([...actors.values()])
    const sent: { ids: string[]; event: WsEvent }[] = []
    vi.spyOn(liveHub, 'publish').mockImplementation((userIds, event) => { sent.push({ ids: [...userIds], event }) })
    await publishTaskChanged(db(), task.id)
    const observer = sent.find((entry) => entry.ids.includes(ids().e3) && entry.event.type === 'task.changed')!
    expect(observer.event).toMatchObject({ task: { subtasks: { total: 0, done: 0 } } })
    expect(sent.some((entry) => entry.ids.includes(ids().m2))).toBe(false)
    sent.length = 0
    await put('m1', task.id, [])
    expect(sent.find((entry) => entry.ids.includes(ids().e3))?.event).toEqual({ type: 'tasks.resync' })
    sent.length = 0
    await publishTaskChanged(db(), task.id)
    expect(sent.some((entry) => entry.ids.includes(ids().e3))).toBe(false)
  })

  it('preserves legacy file rights but gives observers only reading and comment preparation', async () => {
    const task = await seed()
    await put('o', task.id, [ids().e3, ids().m1, ids().e1, ids().adm, ids().o])
    const actors = await loadActors(db(), [ids().e3, ids().m1, ids().e1, ids().adm, ids().o])
    const service = new AttachmentService(db(), {} as FileStorage)
    const actor = actors.get(ids().e3)!
    await expect(service.assertCanUpload(actor, task.id)).rejects.toMatchObject({ status: 403 })
    await expect(service.create(actor, task.id, { storageKey: 'never', fileName: 'denied.txt', sizeBytes: 1, mime: 'text/plain' })).rejects.toMatchObject({ status: 403 })
    await expect(service.assertCanUploadToChat(actor, task.id, db(), { taskOnly: true })).resolves.toBe(task.id)
    const prepared = await service.createChatFile(actor, task.id, { storageKey: `comment/${randomUUID()}`, fileName: 'comment.txt', sizeBytes: 1, mime: 'text/plain' }, { taskOnly: true })
    expect(prepared).toMatchObject({ taskId: null, messageId: null, uploadedBy: actor.id })
    const [oldFile] = await db().insert(attachments).values({ taskId: task.id, uploadedBy: actor.id, fileName: 'old.txt', mime: 'text/plain', sizeBytes: 1, storageKey: `task/${randomUUID()}` }).returning()
    await expect(service.findVisible(actor, oldFile!.id)).resolves.toMatchObject({ id: oldFile!.id })
    await expect(service.remove(actor, oldFile!.id)).rejects.toMatchObject({ status: 403 })
    for (const who of ['m1', 'e1', 'adm', 'o'] as const) await expect(service.assertCanUpload(actors.get(ids()[who])!, task.id)).resolves.toMatchObject({ id: task.id })
  })

  it.each(['task', 'message'] as const)('serializes %s live payload selection with observer removal', async (kind) => {
    const task = await seed()
    await put('m1', task.id, [ids().e3])
    const message = (await company.call('m1', 'POST', `/api/chats/${task.id}/messages`, { body: 'Race payload' })).json<MessageDto>()
    const actors = await loadActors(db(), [ids().m1, ids().e3])
    vi.spyOn(liveHub, 'connected').mockReturnValue([...actors.values()])
    const sent: { ids: string[]; event: WsEvent }[] = []
    vi.spyOn(liveHub, 'publish').mockImplementation((userIds, event) => { sent.push({ ids: [...userIds], event }) })
    const original = audiences.taskAudience
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const selected = new Promise<void>((resolve) => { entered = resolve })
    let once = true
    vi.spyOn(audiences, 'taskAudience').mockImplementation(async (conn, taskId) => {
      const current = await original(conn, taskId)
      if (taskId === task.id && conn !== db() && once) {
        once = false
        entered()
        await gate
      }
      return current
    })
    const publish = () => kind === 'task' ? publishTaskChanged(db(), task.id) : publishToChat(db(), task.id, { type: 'message.created', message })
    const publishing = publish()
    await selected
    const rolledBack = transactionGate(), retry = transactionGate()
    pauseAfterRollback(rolledBack, retry)
    let removed = false
    const removing = put('m1', task.id, []).then((response) => { removed = true; return response })
    try {
      // NOWAIT rolls the writer back; it must not revoke access until this selected payload commits.
      await reached(rolledBack.promise)
      expect(removed).toBe(false)
    } finally {
      release()
      await publishing
      retry.release()
      expect((await removing).statusCode).toBe(200)
    }
    const resync = sent.findIndex((entry) => entry.ids.includes(ids().e3) && entry.event.type === 'tasks.resync')
    expect(resync).toBeGreaterThanOrEqual(0)
    expect(sent.slice(resync + 1).some((entry) => entry.ids.includes(ids().e3) && (entry.event.type === 'task.changed' || entry.event.type === 'message.created'))).toBe(false)
    sent.length = 0
    await publish()
    expect(sent.some((entry) => entry.ids.includes(ids().e3))).toBe(false)
  })

  it('reloads reminder membership after a concurrent removal before creating new notices', async () => {
    const task = await seed({ dueDate: '2026-12-14', createdAt: new Date('2026-11-01T00:00:00Z') })
    await put('m1', task.id, [ids().e3])
    const before = await notices(task.id, ids().e3)
    const original = repository.loadTasks
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const selected = new Promise<void>((resolve) => { entered = resolve })
    let once = true
    vi.spyOn(repository, 'loadTasks').mockImplementation(async (conn, where) => {
      const loaded = await original(conn, where)
      if (once && loaded.some((row) => row.id === task.id)) {
        once = false
        entered()
        await gate
      }
      return loaded
    })
    const scheduler = new Scheduler(db(), loadConfig({ NODE_ENV: 'test' }), {} as Notifier)
    const reminderPass = scheduler as unknown as { reminders(conn: repository.Conn, now: Date): Promise<string[]> }
    // Mirrors tick's existing transaction/structure lock, without invoking delivery or external integrations.
    const running = db().transaction(async (tx) => {
      await lockStructure(tx, 'read')
      return reminderPass.reminders(tx, new Date('2026-12-11T06:30:00Z'))
    })
    await selected
    try {
      expect((await put('m1', task.id, [])).statusCode).toBe(200)
    } finally {
      release()
      await running
    }
    expect((await notices(task.id, ids().e3)).map((row) => row.id)).toEqual(before.map((row) => row.id))
    expect((await notices(task.id, ids().e1)).some((row) => row.event === 'reminder')).toBe(true)
  })

  it('skips a busy reminder parent when a writer holds it and waits on the reminder child', async () => {
    const parent = await seed({ dueDate: '2026-12-14', createdAt: new Date('2026-11-02T00:00:00Z') })
    const child = await seed({ parentId: parent.id, dueDate: '2026-12-14', createdAt: new Date('2026-11-01T00:00:00Z') })
    await put('m1', child.id, [ids().e3])
    const original = repository.loadBareTasks
    let release!: () => void
    let entered!: () => void
    let parentLocked!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const selected = new Promise<void>((resolve) => { entered = resolve })
    const writerHasParent = new Promise<void>((resolve) => { parentLocked = resolve })
    let once = true
    vi.spyOn(repository, 'loadBareTasks').mockImplementation(async (conn, where) => {
      const loaded = await original(conn, where)
      // The fresh, single-task reload happens after the reminder's task lock.
      if (once && loaded.length === 1 && loaded[0]!.id === child.id) {
        once = false
        entered()
        await gate
      }
      return loaded
    })
    const scheduler = new Scheduler(db(), loadConfig({ NODE_ENV: 'test' }), {} as Notifier)
    const reminderPass = scheduler as unknown as { reminders(conn: repository.Conn, now: Date): Promise<string[]> }
    const running = db().transaction(async (tx) => {
      await lockStructure(tx, 'read')
      return reminderPass.reminders(tx, new Date('2026-12-11T06:30:00Z'))
    })
    await selected
    const writer = db().transaction(async (tx) => {
      await lockStructure(tx, 'read')
      await repository.lockTask(tx, parent.id)
      parentLocked()
      await repository.lockTask(tx, child.id)
    })
    await writerHasParent
    try {
      let blocked = false
      for (let attempt = 0; attempt < 100; attempt++) {
        const waiting = await testDb.pool.query("select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock'")
        if (waiting.rowCount) { blocked = true; break }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(blocked).toBe(true)
    } finally {
      release()
      await Promise.all([running, writer])
    }
    expect((await notices(child.id, ids().e1)).some((row) => row.event === 'reminder')).toBe(true)
    expect((await notices(parent.id, ids().e1)).some((row) => row.event === 'reminder')).toBe(false)
  })
})
