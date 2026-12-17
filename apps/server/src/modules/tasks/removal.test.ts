import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachments, chatReads, dueChangeRequests, fileCleanupOutbox, hotRequests, messages, notifications, taskEvents, taskTombstones, tasks, users } from '../../db/schema'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { removalFixture, type RemovalFixture } from '../../test/removal-support'
import { drainFileCleanup, enqueueFileCleanup } from '../attachments/cleanup'
import { PreviewMaker, previewKeyOf } from '../attachments/preview'
import { loadRating } from '../rating/service'
import { liveHub } from '../chats/hub'
import { Scheduler } from '../notifications/scheduler'
import { Notifier } from '../notifications/dispatcher'

describe.skipIf(!TEST_DATABASE_URL)('permanent task removal: authorship, transactions, files and ratings', { timeout: 60_000 }, () => {
  let f: RemovalFixture
  beforeAll(async () => { f = await removalFixture('removal') })
  afterAll(async () => { await f?.close() })
  beforeEach(async () => { await f.reset() })
  const ids = () => f.company.ids

  it.each(['new', 'in_progress', 'done', 'cancelled', 'overdue'] as const)('author removes %s directly, keeps only a minimal repeatable receipt', async (state) => {
    const task = await f.make()
    if (state === 'in_progress') await f.service.transition(await f.actor('e1'), task.id, { to: 'in_progress' })
    if (state === 'done') {
      await f.service.transition(await f.actor('e1'), task.id, { to: 'done' })
      const author = await f.actor('m1'), submission = (await f.service.details(author, task.id)).currentSubmission
      expect(submission).toBeTruthy()
      await expect(f.service.review(author, task.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
    }
    if (state === 'cancelled') await f.service.transition(await f.actor('m1'), task.id, { to: 'done', cancelled: true, comment: 'Тест отмены' })
    if (state === 'overdue') await f.db.update(tasks).set({ dueDate: '2026-10-01' }).where(eq(tasks.id, task.id))
    const me = await f.actor('m1'), preview = await f.removal.preview(me, task.id)
    const first = await f.removal.remove(me, task.id, preview.previewToken)
    expect(await f.removal.remove(me, task.id, preview.previewToken)).toEqual(first)
    expect(await f.db.select().from(tasks)).toEqual([])
    expect(await f.db.select().from(taskEvents)).toEqual([])
    const stored = (await f.db.select().from(taskTombstones))[0]!
    expect(Object.keys(stored).sort()).toEqual(['confirmationDigest', 'operationId', 'removedAt', 'removedBy', 'requestedTaskId', 'taskId'].sort())
    expect(JSON.stringify(stored)).not.toContain(task.title)
    await expect(f.service.details(me, task.id)).rejects.toMatchObject({ status: 404 })
    await expect(f.removal.remove(await f.actor('o'), task.id, preview.previewToken)).rejects.toMatchObject({ status: 404 })
    await expect(f.removal.remove(me, task.id, preview.previewToken + 'tampered')).rejects.toMatchObject({ status: 404 })
  })

  it('owner, administrator, manager and right11 cannot remove another author\'s task', async () => {
    const task = await f.make('e1', { responsibleId: ids().e1 })
    await f.db.update(users).set({ adminRights: { edit_tasks: true } }).where(eq(users.id, ids().e3))
    for (const who of ['o', 'adm', 'm1', 'e3'] as const) await expect(f.removal.preview(await f.actor(who), task.id)).rejects.toMatchObject({ status: 403 })
    expect((await f.service.details(await f.actor('e1'), task.id)).allowedActions.remove).toBe(true)
    expect((await f.service.details(await f.actor('o'), task.id)).allowedActions.remove).toBe(false)
  })

  it('preview includes closed descendants; a foreign-author closed child refuses the complete operation', async () => {
    const parent = await f.make()
    const mine = await f.make('m1', { parentId: parent.id })
    await f.service.transition(await f.actor('e1'), mine.id, { to: 'done' })
    const author = await f.actor('m1'), submission = (await f.service.details(author, mine.id)).currentSubmission
    expect(submission).toBeTruthy()
    await expect(f.service.review(author, mine.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
    expect((await f.removal.preview(await f.actor('m1'), parent.id)).tasks.map((task) => task.id).sort()).toEqual([parent.id, mine.id].sort())
    const foreign = await f.make('e1', { parentId: parent.id, responsibleId: ids().e1 })
    await f.service.transition(await f.actor('e1'), foreign.id, { to: 'done' })
    await expect(f.removal.preview(await f.actor('m1'), parent.id)).rejects.toMatchObject({ status: 409, body: { error: 'foreign_subtasks' } })
    expect(await f.db.select().from(tasks)).toHaveLength(3)
    expect(await f.db.select().from(taskTombstones)).toEqual([])
  })

  it('stale composition, changed content, changed actor and cross-task token never delete partially', async () => {
    const parent = await f.make(), other = await f.make(), me = await f.actor('m1')
    const preview = await f.removal.preview(me, parent.id)
    await f.make('m1', { parentId: parent.id })
    await expect(f.removal.remove(me, parent.id, preview.previewToken)).rejects.toMatchObject({ status: 409 })
    const next = await f.removal.preview(me, parent.id)
    await f.chats.post(me, parent.id, { body: 'Новое сообщение после preview' })
    await expect(f.removal.remove(me, parent.id, next.previewToken)).rejects.toMatchObject({ status: 409 })
    await expect(f.removal.remove(me, other.id, next.previewToken)).rejects.toMatchObject({ status: 409 })
    await f.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, me.id))
    await expect(f.removal.remove(me, parent.id, next.previewToken)).rejects.toMatchObject({ status: 401 })
    expect(await f.db.select().from(tasks)).toHaveLength(3)
    expect(await f.db.select().from(taskTombstones)).toEqual([])
  })

  it('a failed physical DELETE rolls back tombstones, file queue and operational cascades', async () => {
    const task = await f.make(), me = await f.actor('m1')
    await f.files.create(me, task.id, { storageKey: `tasks/${task.id}/rollback`, fileName: 'Файл', mime: 'text/plain', sizeBytes: 1 })
    const preview = await f.removal.preview(me, task.id)
    await f.testDb.pool.query("CREATE FUNCTION fail_task_removal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic task removal failure' USING ERRCODE='23514'; END $$")
    await f.testDb.pool.query('CREATE TRIGGER fail_task_removal BEFORE DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION fail_task_removal()')
    try {
      await expect(f.removal.remove(me, task.id, preview.previewToken)).rejects.toMatchObject({ cause: { code: '23514' } })
      expect(await f.db.select().from(tasks)).toHaveLength(1)
      expect(await f.db.select().from(attachments)).toHaveLength(1)
      expect(await f.db.select().from(taskTombstones)).toEqual([])
      expect(await f.db.select().from(fileCleanupOutbox)).toEqual([])
    } finally {
      await f.testDb.pool.query('DROP TRIGGER fail_task_removal ON tasks')
      await f.testDb.pool.query('DROP FUNCTION fail_task_removal()')
    }
  })

  it('task/message/unsent files and text read keys disappear atomically; failed object cleanup retries original and preview', async () => {
    const task = await f.make(), me = await f.actor('m1')
    const keys = ['task', 'message', 'unsent'].map((part) => `tasks/${task.id}/${part}`)
    for (const key of keys) {
      await f.storage.put(key, Readable.from('bytes'), { contentType: 'image/png', size: 5 })
      await f.storage.put(previewKeyOf(key), Readable.from('small'), { contentType: 'image/webp', size: 5 })
    }
    await f.files.create(me, task.id, { storageKey: keys[0]!, fileName: 'Оригинал', mime: 'image/png', sizeBytes: 5 })
    const sent = await f.files.createChatFile(me, task.id, { storageKey: keys[1]!, fileName: 'Переписка', mime: 'image/png', sizeBytes: 5 })
    await f.chats.post(me, task.id, { body: '@e1 Тест', attachmentIds: [sent.id] })
    await f.files.createChatFile(me, task.id, { storageKey: keys[2]!, fileName: 'Не отправлено', mime: 'image/png', sizeBytes: 5 })
    await f.chats.markRead(await f.actor('e1'), task.id)
    await f.dropTask(task.id)
    for (const table of [attachments, messages, chatReads, notifications]) expect(await f.db.select().from(table)).toEqual([])
    const failed = { ...f.storage, delete: async () => { throw Error('synthetic storage down') } } as unknown as typeof f.storage
    await drainFileCleanup(f.db, failed)
    expect((await f.db.select().from(fileCleanupOutbox)).every((row) => row.attempts === 1)).toBe(true)
    await drainFileCleanup(f.db, f.storage, new Date(Date.now() + 10_000))
    expect(await f.db.select().from(fileCleanupOutbox)).toEqual([])
    for (const key of keys) { await expect(f.storage.get(key)).rejects.toThrow(); await expect(f.storage.get(previewKeyOf(key))).rejects.toThrow() }
  })

  it('late preview rendering re-enqueues cleanup, while a failed ownership lookup preserves live original/preview', async () => {
    const task = await f.make(), me = await f.actor('m1'), key = `tasks/${task.id}/preview`
    await f.storage.put(key, Readable.from('bytes'), { contentType: 'image/png', size: 5 })
    const file = await f.files.create(me, task.id, { storageKey: key, fileName: 'Фото', mime: 'image/png', sizeBytes: 5 })
    let entered!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { entered = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const maker = new PreviewMaker(f.storage, { stillThere: (id) => f.files.exists(id), orphaned: (key) => enqueueFileCleanup(f.db, [key]), log: { warn() {} },
      render: async () => { entered(); await released; return Buffer.from('late') } })
    const rendering = maker.make({ id: file.id, storageKey: key })
    await paused
    await f.dropTask(task.id); await drainFileCleanup(f.db, f.storage)
    const deleting = vi.spyOn(f.storage, 'delete').mockRejectedValue(Error('synthetic orphan cleanup failure'))
    resume(); await rendering; deleting.mockRestore()
    expect(await f.db.select().from(fileCleanupOutbox)).toHaveLength(1)
    await drainFileCleanup(f.db, f.storage, new Date(Date.now() + 1000))
    await expect(f.storage.get(previewKeyOf(key))).rejects.toThrow()
    const liveKey = `tasks/${randomUUID()}/live`
    await f.storage.put(liveKey, Readable.from('bytes'), { contentType: 'image/png', size: 5 })
    const enqueue = vi.fn()
    const unknown = new PreviewMaker(f.storage, { stillThere: async () => { throw Error('DB temporarily unavailable') }, orphaned: enqueue, log: { warn() {} }, render: async () => Buffer.from('safe') })
    await unknown.make({ id: randomUUID(), storageKey: liveKey })
    expect(enqueue).not.toHaveBeenCalled()
    for (const key of [liveKey, previewKeyOf(liveKey)]) { const object = await f.storage.get(key); object.stream.destroy() }
  })

  it.each(['asking', 'holder'] as const)('both hot-request sides and exact pending notices are invalidated when removing %s', async (side) => {
    const holder = await f.make('o', { priority: 'hot' }), asking = await f.make('m1', { priority: 'high' })
    const request = await f.service.requestHot(await f.actor('m1'), asking.id, {})
    // Include the opposite notice too; the surviving task's FK would not cascade either notice automatically.
    await f.db.insert(notifications).values({ userId: ids().e1, event: 'changed', taskId: asking.id, dedupeKey: `hot_decision:${request.id}`, payload: { title: 'Тест' }, pushMode: 'instant' })
    const publish = vi.spyOn(liveHub, 'publish'), broadcast = vi.spyOn(liveHub, 'broadcast')
    try {
      await f.dropTask(side === 'asking' ? asking.id : holder.id, side === 'asking' ? 'm1' : 'o')
      expect(await f.db.select().from(hotRequests)).toEqual([])
      expect(await f.db.select().from(notifications).where(inArray(notifications.dedupeKey, [`hot_request:${request.id}`, `hot_decision:${request.id}`]))).toEqual([])
      expect(broadcast).toHaveBeenCalledWith({ type: 'data.changed' })
      expect(publish.mock.calls.some(([, event]) => event.type === 'task.changed' || event.type === 'task.removed')).toBe(true)
    } finally { publish.mockRestore(); broadcast.mockRestore() }
  })

  it('removing a child removes borrowed family visibility and refreshes a global non-viewer safely', async () => {
    const parent = await f.make('m1', { responsibleId: ids().e2 }), child = await f.make('m1', { parentId: parent.id, responsibleId: ids().e3 })
    const viewer = await f.actor('e3'), outsider = await f.actor('l2')
    const connected = vi.spyOn(liveHub, 'connected').mockReturnValue([viewer, outsider])
    const publish = vi.spyOn(liveHub, 'publish'), broadcast = vi.spyOn(liveHub, 'broadcast')
    try {
      await f.dropTask(child.id)
      expect(publish).toHaveBeenCalledWith(expect.arrayContaining([viewer.id]), { type: 'task.removed', taskId: child.id, permanent: true })
      expect(publish).toHaveBeenCalledWith(expect.arrayContaining([viewer.id]), { type: 'task.removed', taskId: parent.id })
      expect(broadcast).toHaveBeenCalledWith({ type: 'data.changed' })
      expect(broadcast.mock.calls.some(([event]) => JSON.stringify(event).includes(parent.title))).toBe(false)
      await expect(f.service.details(viewer, parent.id)).rejects.toMatchObject({ status: 404 })
    } finally { connected.mockRestore(); publish.mockRestore(); broadcast.mockRestore() }
  })

  async function ratedTask() {
    const task = await f.make('m1', { dueDate: '2026-10-12' })
    await f.db.update(tasks).set({ status: 'done', completedAt: new Date('2026-10-12T09:00:00Z') }).where(eq(tasks.id, task.id))
    const [request] = await f.db.insert(dueChangeRequests).values({ taskId: task.id, requestedBy: ids().e2, newDueDate: '2026-10-12', reason: 'Тест',
      state: 'approved', decidedBy: ids().m1, createdAt: new Date('2026-09-10T08:00:00Z'), decidedAt: new Date('2026-09-10T09:00:00Z') }).returning()
    await f.db.insert(taskEvents).values({ taskId: task.id, type: 'due_changed', at: new Date('2026-09-10T09:00:00Z'), payload: { requestId: request!.id, from: { dueDate: '2026-09-10' }, to: { dueDate: '2026-10-12' } } })
    return task
  }
  it('rating removes awards, penalties and another requester in their original periods, preserving published snapshots', async () => {
    const task = await ratedTask(), now = new Date('2026-11-06T10:00:00Z')
    const september = await loadRating(f.db, 'month', '2026-09-10', now), october = await loadRating(f.db, 'month', '2026-10-12', now)
    expect(september.rows.find((row) => row.userId === ids().e2)!.points).toBeLessThan(0)
    expect(october.rows.find((row) => row.userId === ids().e1)!.points).toBeGreaterThan(0)
    const [published] = await f.db.insert(messages).values({ kind: 'top_five', authorId: null, body: 'Опубликованный снимок', payload: { rows: october.rows } }).returning()
    await f.dropTask(task.id)
    for (const at of ['2026-09-10', '2026-10-12']) expect((await loadRating(f.db, 'month', at, now)).rows).toEqual([])
    expect((await f.db.select().from(messages).where(eq(messages.id, published!.id)))[0]!.payload).toEqual(published!.payload)
  })

  it('rating first read followed by a committed delete is a complete old snapshot, also inside caller transactions', async () => {
    const task = await ratedTask(), me = await f.actor('m1'), at = '2026-09-10', now = new Date('2026-11-06T10:00:00Z')
    const expected = await loadRating(f.db, 'month', at, now), preview = await f.removal.preview(me, task.id)
    let first = true
    const execute = f.db.execute.bind(f.db), select = f.db.select.bind(f.db)
    const maybeRemove = async <T,>(result: T) => { if (first) { first = false; await f.removal.remove(me, task.id, preview.previewToken) }; return result }
    // Both APIs are wrapped: the former4SELECT implementation would lose the approved request after the first read.
    const proxy = new Proxy(f.db, { get(target, key) {
      if (key === 'execute') return async (...args: Parameters<typeof execute>) => maybeRemove(await execute(...args))
      if (key === 'select') return (...args: Parameters<typeof select>) => {
        const query = select(...args)
        const wrap = (value: unknown): unknown => new Proxy(value as object, { get(obj, field) {
          if (field === 'then') return (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(obj).then(maybeRemove).then(resolve, reject)
          const item = Reflect.get(obj, field); return typeof item === 'function' ? (...params: unknown[]) => wrap(item.apply(obj, params)) : item
        } })
        return wrap(query)
      }
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
    } })
    expect(await loadRating(proxy, 'month', at, now)).toEqual(expected)
    expect(first).toBe(false)
    expect((await f.db.transaction((tx) => loadRating(tx, 'month', at, now))).rows).toEqual([])
  })

  it('pending controlled notifications and later scheduler ticks cannot recreate removed task data', async () => {
    const task = await f.make('m1', { dueDate: '2026-11-04' })
    await f.dropTask(task.id)
    const notifier = new Notifier(f.db, f.config)
    const scheduler = new Scheduler(f.db, f.config, notifier)
    await scheduler.tick(new Date('2026-11-06T09:15:00Z'))
    expect(await f.db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id))).toEqual([])
    expect(await f.db.select().from(notifications).where(eq(notifications.taskId, task.id))).toEqual([])
  })
})
