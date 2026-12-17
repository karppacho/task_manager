import { randomUUID } from 'node:crypto'
import type { Actor, Task } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedReferenceData } from '../../db/reference-data'
import { notificationDefaults, notificationPrefs, notifications, taskEvents, taskObservers, tasks } from '../../db/schema'
import { text, useMcp } from '../../mcp/test-helpers'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { EventLog } from '../tasks/events'
import { TaskService } from '../tasks/service'
import { NotificationService } from './service'

describe.skipIf(!TEST_DATABASE_URL)('task acceptance notifications', { timeout: 30_000 }, () => {
  // Real service/API/MCP paths, an isolated migrated DB and synthetic accounts; no delivery credentials.
  const mcp = useMcp()
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  const actor = (who: 'm1' | 'e1' | 'e2'): Actor => ({ id: ids()[who], role: 'member', isAdmin: false })
  const service = () => new TaskService(db())
  const started = (taskId: string) => db().select().from(notifications).where(and(eq(notifications.taskId, taskId), eq(notifications.event, 'started')))
  const history = (taskId: string) => db().select().from(taskEvents).where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'task_started')))

  afterEach(() => vi.restoreAllMocks())

  async function seed(extra: Partial<typeof tasks.$inferInsert> = {}, observers: string[] = []) {
    const [task] = await db().insert(tasks).values({ title: `Acceptance ${randomUUID()}`, authorId: ids().m1, responsibleId: ids().e1, dueDate: '2099-01-15', ...extra }).returning()
    if (observers.length) await db().insert(taskObservers).values(observers.map((userId) => ({ taskId: task!.id, userId })))
    return task!
  }

  it.each(['service', 'API', 'MCP'] as const)('%s acceptance notifies author and observers once, with no actor notice', async (path) => {
    const task = await seed({}, [ids().m1, ids().e1, ids().e3])
    if (path === 'service') {
      await service().transition(actor('e1'), task.id, { to: 'in_progress', comment: 'Начал' })
    } else if (path === 'API') {
      const result = await mcp.company.call('e1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress', comment: 'Начал' })
      expect(result.statusCode, result.body).toBe(200)
      expect(result.json<Task>().status).toBe('in_progress')
    } else {
      const result = await mcp.tool('e1', 'accept_task', { task_id: task.id, comment: 'Начал' })
      expect(result.isError, text(result)).toBeUndefined()
      expect(result.structuredContent!.task.status).toBe('in_progress')
    }
    const events = await history(task.id)
    expect(events).toHaveLength(1)
    const notices = await started(task.id)
    expect(notices.map((row) => row.userId).sort()).toEqual([ids().m1, ids().e3].sort())
    for (const notice of notices) expect(notice).toMatchObject({
      pushMode: 'instant', telegramMode: 'off', dedupeKey: `started:${events[0]!.id}`,
      payload: { event: 'task_started', eventId: events[0]!.id, actorId: ids().e1, title: 'Задача принята в работу · E1 Тестов', body: `«${task.title}» · Начал` },
    })
  })

  it('notifies the author without observers; a self-authored acceptance stays silent for the actor', async () => {
    const ordinary = await seed()
    await service().transition(actor('e1'), ordinary.id, { to: 'in_progress' })
    expect((await started(ordinary.id)).map((row) => row.userId)).toEqual([ids().m1])
    const own = await seed({ authorId: ids().e1 }, [ids().e1])
    await service().transition(actor('e1'), own.id, { to: 'in_progress' })
    expect(await started(own.id)).toEqual([])
    const observedOwn = await seed({ authorId: ids().e1 }, [ids().e1, ids().e3])
    await service().transition(actor('e1'), observedOwn.id, { to: 'in_progress' })
    expect((await started(observedOwn.id)).map((row) => row.userId)).toEqual([ids().e3])
  })

  it('adds only the new defaults and preserves existing changed/digest preferences and stored history', async () => {
    const defaultsBefore = await db().select().from(notificationDefaults).where(eq(notificationDefaults.event, 'changed'))
    const prefs = [
      { userId: ids().m1, event: 'changed', channel: 'push' as const, mode: 'digest' as const },
      { userId: ids().m1, event: 'changed', channel: 'telegram' as const, mode: 'digest' as const },
    ]
    try {
      await db().insert(notificationPrefs).values(prefs)
      await db().update(notificationDefaults).set({ mode: 'digest' }).where(and(eq(notificationDefaults.event, 'changed'), eq(notificationDefaults.channel, 'push')))
      await db().delete(notificationDefaults).where(eq(notificationDefaults.event, 'started'))
      const old = await seed({ status: 'in_progress', startedAt: new Date() })
      await db().insert(taskEvents).values({ taskId: old.id, actorId: ids().e1, type: 'task_started', payload: { from: 'new', to: 'in_progress' } })
      const [queued] = await db().insert(notifications).values({ userId: ids().m1, taskId: old.id, event: 'changed', pushMode: 'digest', telegramMode: 'digest', telegramDeliveredAt: null, payload: { title: 'Старая запись', body: old.title } }).returning()
      const fresh = new NotificationService(db())
      expect((await fresh.prefs(actor('m1'))).find((pref) => pref.kind === 'started')).toEqual({ kind: 'started', push: 'instant', telegram: 'off' })
      expect((await seedReferenceData(db())).notificationDefaults).toBe(3)
      expect((await seedReferenceData(db())).notificationDefaults).toBe(0)
      expect(await db().select().from(notificationDefaults).where(and(eq(notificationDefaults.event, 'changed'), eq(notificationDefaults.channel, 'push')))).toMatchObject([{ mode: 'digest' }])
      expect(await db().select().from(notifications).where(eq(notifications.id, queued!.id))).toEqual([queued])
      expect(await db().select().from(notificationPrefs).where(eq(notificationPrefs.userId, ids().m1))).toEqual(expect.arrayContaining(prefs.map((pref) => expect.objectContaining(pref))))
      expect((await fresh.prefs(actor('m1'))).find((pref) => pref.kind === 'changed')).toEqual({ kind: 'changed', push: 'digest', telegram: 'digest' })
      expect(await started(old.id)).toEqual([])
      const task = await seed({}, [ids().e3])
      await service().transition(actor('e1'), task.id, { to: 'in_progress' })
      expect((await started(task.id)).map((row) => row.pushMode)).toEqual(['instant', 'instant'])
    } finally {
      await db().delete(notificationPrefs).where(eq(notificationPrefs.userId, ids().m1))
      for (const row of defaultsBefore) await db().update(notificationDefaults).set({ mode: row.mode }).where(and(eq(notificationDefaults.event, row.event), eq(notificationDefaults.channel, row.channel)))
    }
  })

  it('honors new-kind personal/default modes without resetting existing choices', async () => {
    const preferences = new NotificationService(db())
    try {
      await db().update(notificationDefaults).set({ mode: 'digest' }).where(and(eq(notificationDefaults.event, 'started'), eq(notificationDefaults.channel, 'push')))
      await preferences.setPref(actor('m1'), { kind: 'started', push: 'off', telegram: 'digest' })
      const task = await seed({}, [ids().e3])
      await service().transition(actor('e1'), task.id, { to: 'in_progress' })
      expect((await started(task.id)).find((row) => row.userId === ids().m1)).toMatchObject({ pushMode: 'off', deliveredAt: expect.any(Date) })
      expect((await started(task.id)).find((row) => row.userId === ids().e3)).toMatchObject({ pushMode: 'digest' })
      await seedReferenceData(db())
      expect((await preferences.prefs(actor('m1'))).find((pref) => pref.kind === 'started')).toEqual({ kind: 'started', push: 'off', telegram: 'digest' })
    } finally {
      await db().delete(notificationPrefs).where(eq(notificationPrefs.userId, ids().m1))
      await db().update(notificationDefaults).set({ mode: 'instant' }).where(and(eq(notificationDefaults.event, 'started'), eq(notificationDefaults.channel, 'push')))
    }
  })

  it('does not replay acceptance history for an observer added later or on a repeated start', async () => {
    const task = await seed()
    await service().transition(actor('e1'), task.id, { to: 'in_progress' })
    const before = await started(task.id)
    await service().setObservers(actor('m1'), task.id, { userIds: [ids().e3] })
    await expect(service().transition(actor('e1'), task.id, { to: 'in_progress' })).rejects.toMatchObject({ status: 400, body: { error: 'invalid_transition' } })
    expect(await started(task.id)).toEqual(before)
    expect(await history(task.id)).toHaveLength(1)
  })

  it('serializes concurrent starts into one acceptance event and one notice per recipient', async () => {
    const task = await seed({}, [ids().m1, ids().e3])
    const results = await Promise.allSettled([
      service().transition(actor('e1'), task.id, { to: 'in_progress' }),
      service().transition(actor('e1'), task.id, { to: 'in_progress' }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([{ reason: { status: 400, body: { error: 'invalid_transition' } } }])
    expect(await history(task.id)).toHaveLength(1)
    expect((await started(task.id)).map((row) => row.userId).sort()).toEqual([ids().m1, ids().e3].sort())
  })

  it('keeps a new acceptance after reassignment separate from the previous unread acceptance', async () => {
    const task = await seed({}, [ids().e3])
    await service().transition(actor('e1'), task.id, { to: 'in_progress' })
    await service().update(actor('m1'), task.id, { responsibleId: ids().e2 })
    await service().transition(actor('e2'), task.id, { to: 'in_progress' })
    expect(await history(task.id)).toHaveLength(2)
    const notices = await started(task.id)
    for (const userId of [ids().m1, ids().e3]) {
      const own = notices.filter((row) => row.userId === userId)
      expect(own).toHaveLength(2)
      expect(new Set(own.map((row) => row.dedupeKey)).size).toBe(2)
      expect(own.map((row) => row.payload.actorId).sort()).toEqual([ids().e1, ids().e2].sort())
    }
  })

  it('reloads current observers when acceptance waits for a concurrent removal to commit', async () => {
    const task = await seed({}, [ids().e3])
    const original = EventLog.prototype.record
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const removed = new Promise<void>((resolve) => { entered = resolve })
    vi.spyOn(EventLog.prototype, 'record').mockImplementation(async function (this: EventLog, taskArg, type, payload) {
      if (taskArg.id === task.id && type === 'observers_changed') { entered(); await gate }
      return original.call(this, taskArg, type, payload)
    })
    const removing = service().setObservers(actor('m1'), task.id, { userIds: [] })
    await removed
    const transaction = db().transaction.bind(db())
    type Transaction = Parameters<Parameters<typeof transaction>[0]>[0]
    let rolledBack!: () => void, retry!: () => void
    const afterRollback = new Promise<void>((resolve) => { rolledBack = resolve })
    const continueRetry = new Promise<void>((resolve) => { retry = resolve })
    let first = true
    vi.spyOn(db(), 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof transaction>[1]): Promise<T> => {
      try { return await transaction(action, config) } catch (error) {
        const pg = error as { code?: string; cause?: { code?: string } }
        if (first && (pg.cause?.code ?? pg.code) === '55P03') {
          first = false
          rolledBack()
          await continueRetry
        }
        throw error
      }
    })
    const accepting = service().transition(actor('e1'), task.id, { to: 'in_progress' })
    void accepting.catch(() => {}) // The original promise is still asserted below after releasing both gates.
    try {
      await afterRollback
      expect(await history(task.id)).toHaveLength(0)
    } finally {
      release()
      try { await removing } finally { retry() }
      await accepting
    }
    expect((await started(task.id)).map((row) => row.userId)).toEqual([ids().m1])
    expect(await history(task.id)).toHaveLength(1)
  })
})
