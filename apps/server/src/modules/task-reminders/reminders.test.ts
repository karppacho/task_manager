import { randomBytes, randomUUID } from 'node:crypto'
import type { Task, TaskReminderDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { hashToken } from '../../auth'
import { notifications, pushSubscriptions, sessions, taskCoexecutors, taskEvents, taskReminderPushes, taskReminders, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { loadActors } from '../rights/actor'
import type { ServiceActor } from '../rights/service-actor'
import { TaskService } from '../tasks/service'
import { TaskRemovalService } from '../tasks/removal'
import { disableUser, unblockUser } from '../people/service'
import { Notifier } from '../notifications/dispatcher'
import { TaskReminderService } from './service'
import { triggerTaskReminders } from './scheduler'
import { deliverPersonalReminderPushes } from './delivery'

const webpush = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }))
vi.mock('web-push', () => ({ default: webpush, ...webpush }))
const config = loadConfig({ NODE_ENV: 'test', VAPID_PUBLIC_KEY: 'BPublicKeyForTests', VAPID_PRIVATE_KEY: 'private-key-for-tests' })
const before = new Date('2090-11-17T09:00:00Z')
const due = new Date('2090-11-18T07:30:00Z')

describe.skipIf(!TEST_DATABASE_URL)('private task reminders, lifecycle and durable device delivery', { timeout: 30_000 }, () => {
  let testDb: TestDb, app: FastifyInstance, company: Company, service: TaskReminderService, taskService: TaskService
  const db = () => testDb.db
  const actor = async (who: Person): Promise<ServiceActor> => {
    const loaded = (await loadActors(db(), [company.ids[who]])).get(company.ids[who])!
    return { ...loaded, rights: loaded.rights ?? [], isAdmin: loaded.isAdmin ?? loaded.role === 'owner' }
  }
  beforeAll(async () => {
    testDb = await createTestDb(); app = buildApp(config, { db: db() }); await app.ready(); company = await createCompany(testDb, app)
    service = new TaskReminderService(db(), () => before); taskService = new TaskService(db())
  }, 60_000)
  afterAll(async () => { await app?.close(); await testDb?.drop() }, 60_000)
  beforeEach(async () => {
    await db().delete(tasks); await db().delete(pushSubscriptions)
    webpush.sendNotification.mockReset(); webpush.sendNotification.mockResolvedValue({ statusCode: 201 })
  })
  async function task(extra: Partial<typeof tasks.$inferInsert> = {}): Promise<Task> {
    const [row] = await db().insert(tasks).values({ title: 'Договор', authorId: company.ids.m1, responsibleId: company.ids.e1, dueDate: '2099-01-14', ...extra }).returning()
    await db().insert(taskCoexecutors).values({ taskId: row!.id, userId: company.ids.e2 })
    return (await taskService.details(await actor('e1'), row!.id)).task
  }
  const create = async (taskId: string, who: Person = 'e1', comment: string | null = 'Мой личный комментарий') => service.create(await actor(who), taskId, { remindAt: due.toISOString(), comment })
  const personal = () => db().select().from(notifications).where(eq(notifications.event, 'personal_reminder'))
  async function subscribe(who: Person, device: string) {
    const [sub] = await db().insert(pushSubscriptions).values({ userId: company.ids[who], endpoint: `https://fcm.googleapis.com/fcm/send/${device}`, p256dh: 'p', auth: 'a' }).returning()
    return sub!
  }
  it('allows responsible and coexecutor separately; refuses owner, administrator and unrelated user; writes no task history or shared fields', async () => {
    const t = await task(), initialEvents = await db().select().from(taskEvents)
    const first = await create(t.id), second = await create(t.id, 'e2', 'Только соисполнителю')
    expect(first.id).not.toBe(second.id)
    for (const who of ['o', 'adm', 'm1'] as const) await expect(create(t.id, who)).rejects.toMatchObject({ status: 403 })
    await expect(create(t.id, 'e3')).rejects.toMatchObject({ status: 404 })
    await expect(service.getOwned(await actor('o'), first.id)).rejects.toMatchObject({ status: 404 })
    await expect(service.update(await actor('e2'), first.id, { expectedUpdatedAt: first.updatedAt, comment: 'Чужое' })).rejects.toMatchObject({ status: 404 })
    expect((await service.list(await actor('e2'))).items.map(row => row.comment)).toEqual(['Только соисполнителю'])
    const shared = await taskService.details(await actor('o'), t.id)
    expect(JSON.stringify(shared)).not.toContain(first.comment)
    expect(shared.task.updatedAt).toBe(t.updatedAt)
    expect(await db().select().from(taskEvents)).toEqual(initialEvents)
  })
  it('enforces one active reminder under concurrent creates and permits a fresh ID after cancellation', async () => {
    const t = await task()
    const results = await Promise.allSettled([create(t.id), create(t.id)])
    expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(row => row.status === 'rejected')).toHaveLength(1)
    const first = (await service.getForTask(await actor('e1'), t.id)).reminder!
    await service.cancel(await actor('e1'), first.id, { expectedUpdatedAt: first.updatedAt })
    expect((await create(t.id)).id).not.toBe(first.id)
  })
  it('rejects stale versions, clears only the private comment, and never shifts the task deadline', async () => {
    const t = await task(), first = await create(t.id)
    const changed = await service.update(await actor('e1'), first.id, { expectedUpdatedAt: first.updatedAt, comment: null, remindAt: '2090-11-18T11:00:00+03:00' })
    expect(changed.comment).toBeNull(); expect(changed.remindAt).toBe('2090-11-18T08:00:00.000Z')
    expect(changed.updatedAt).not.toBe(first.updatedAt)
    await expect(service.cancel(await actor('e1'), first.id, { expectedUpdatedAt: first.updatedAt })).rejects.toMatchObject({ status: 409 })
    await expect(service.create(await actor('e2'), t.id, { remindAt: before.toISOString() })).rejects.toMatchObject({ status: 400 })
    expect((await taskService.details(await actor('e1'), t.id)).task.dueDate).toBe(t.dueDate)
  })
  it('fires at the selected instant once, catches up after restart and keeps same-task reminders separate', async () => {
    const t = await task(); await create(t.id); await create(t.id, 'e2')
    expect(await triggerTaskReminders(db(), new Date(due.getTime() - 1))).toEqual([])
    expect(await personal()).toHaveLength(0)
    await Promise.all([triggerTaskReminders(db(), due), triggerTaskReminders(db(), due)])
    await triggerTaskReminders(db(), new Date(due.getTime() + 86_400_000))
    const rows = await personal(); expect(rows).toHaveLength(2)
    expect(rows.map(row => row.pushMode)).toEqual(['instant', 'instant'])
    expect(rows.every(row => row.telegramMode === 'off')).toBe(true)
    expect(rows.every(row => String(row.payload.body).includes('Мой личный комментарий'))).toBe(true)
    expect((await new TaskReminderService(db()).getForTask(await actor('e1'), t.id)).reminder).toBeNull()
  })
  it('lets cancellation or a move committed before the due claim win without an obsolete notification', async () => {
    const t = await task(), first = await create(t.id)
    const moved = await service.update(await actor('e1'), first.id, { expectedUpdatedAt: first.updatedAt, remindAt: '2090-11-19T10:30:00+03:00' })
    await triggerTaskReminders(db(), due); expect(await personal()).toHaveLength(0)
    await service.cancel(await actor('e1'), moved.id, { expectedUpdatedAt: moved.updatedAt })
    await triggerTaskReminders(db(), new Date('2090-11-20T10:30:00Z')); expect(await personal()).toHaveLength(0)
  })
  it('skips a busy task instead of blocking a family mutation and catches it on the next tick', async () => {
    const t = await task(); await create(t.id)
    const connection = await testDb.pool.connect()
    try {
      await connection.query('BEGIN'); await connection.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [t.id])
      expect(await triggerTaskReminders(db(), due)).toEqual([])
      expect(await personal()).toHaveLength(0)
    } finally { await connection.query('ROLLBACK'); connection.release() }
    await triggerTaskReminders(db(), due); expect(await personal()).toHaveLength(1)
  })
  it('serializes cancellation racing the due claim: cancelled means no notification, triggered means one', async () => {
    const t = await task(), first = await create(t.id)
    const [cancelled] = await Promise.allSettled([
      service.cancel(await actor('e1'), first.id, { expectedUpdatedAt: first.updatedAt }),
      triggerTaskReminders(db(), due),
    ])
    const [row] = await db().select().from(taskReminders).where(eq(taskReminders.id, first.id))
    expect(['cancelled', 'triggered']).toContain(row!.state)
    expect(await personal()).toHaveLength(row!.state === 'cancelled' ? 0 : 1)
    expect(cancelled.status).toBe(row!.state === 'cancelled' ? 'fulfilled' : 'rejected')
  })
  it('cancels on coexecutor removal and responsibility transfer, without resurrecting after reassignment', async () => {
    const t = await task(), first = await create(t.id), second = await create(t.id, 'e2')
    await taskService.setCoexecutors(await actor('m1'), t.id, { userIds: [] })
    expect((await db().select().from(taskReminders).where(eq(taskReminders.id, second.id)))[0]!.state).toBe('cancelled')
    await taskService.update(await actor('m1'), t.id, { responsibleId: company.ids.e2 })
    expect((await db().select().from(taskReminders).where(eq(taskReminders.id, first.id)))[0]!.state).toBe('cancelled')
    await taskService.update(await actor('m1'), t.id, { responsibleId: company.ids.e1 })
    await triggerTaskReminders(db(), due); expect(await personal()).toHaveLength(0)
  })
  it('cancels at submission and keeps the old reminder cancelled after reopening', async () => {
    const t = await task(), first = await create(t.id)
    await taskService.transition(await actor('e1'), t.id, { to: 'done' })
    expect((await db().select().from(taskReminders).where(eq(taskReminders.id, first.id)))[0]!.state).toBe('cancelled')
    const details = await taskService.details(await actor('m1'), t.id)
    await taskService.review(await actor('m1'), t.id, { action: 'return', submissionEventId: details.currentSubmission!.eventId, comment: 'Доработать' })
    await triggerTaskReminders(db(), due); expect(await personal()).toHaveLength(0)
  })
  it('blocking cancels before unblocking; no old reminder is restored', async () => {
    const t = await task(), first = await create(t.id, 'e2')
    await disableUser(db(), await actor('o'), company.ids.e2)
    await unblockUser(db(), await actor('o'), company.ids.e2)
    expect((await db().select().from(taskReminders).where(eq(taskReminders.id, first.id)))[0]!.state).toBe('cancelled')
    await triggerTaskReminders(db(), due); expect(await personal()).toHaveLength(0)
    expect((await company.call('e2', 'GET', '/api/auth/me')).statusCode).toBe(401)
    // An unblock intentionally retains no old login. Later cases use a newly authenticated fixture session.
    const token = randomBytes(32).toString('base64url')
    await db().insert(sessions).values({ userId: company.ids.e2, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
    company.tokens.e2 = token
  })
  it('permanent task removal cascades reminder, notification and delivery records', async () => {
    const t = await task(); await subscribe('e1', 'cascade'); await create(t.id); await triggerTaskReminders(db(), due)
    const removal = new TaskRemovalService(db()), author = await actor('m1')
    const preview = await removal.preview(author, t.id); await removal.remove(author, t.id, preview.previewToken)
    expect(await db().select().from(taskReminders)).toEqual([])
    expect(await db().select().from(taskReminderPushes)).toEqual([])
    expect(await personal()).toEqual([])
  })
  it('retries only the failed device; the legacy dispatcher cannot claim a personal push', async () => {
    const t = await task(); await subscribe('e1', 'ok'); await subscribe('e1', 'retry'); await create(t.id); await triggerTaskReminders(db(), due)
    await new Notifier(db(), config).deliverPending(); expect(webpush.sendNotification).not.toHaveBeenCalled()
    let failed = false
    webpush.sendNotification.mockImplementation(async (sub: { endpoint: string }) => { if (sub.endpoint.endsWith('/retry') && !failed) { failed = true; throw { statusCode: 503 } }; return { statusCode: 201 } })
    await deliverPersonalReminderPushes(db(), config, undefined, due)
    expect((await personal())[0]!.deliveredAt).toBeNull()
    await deliverPersonalReminderPushes(db(), config, undefined, new Date(due.getTime() + 61_000))
    expect(webpush.sendNotification.mock.calls.filter(([sub]) => sub.endpoint.endsWith('/ok'))).toHaveLength(1)
    expect(webpush.sendNotification.mock.calls.filter(([sub]) => sub.endpoint.endsWith('/retry'))).toHaveLength(2)
    expect((await personal())[0]!.deliveredAt).not.toBeNull()
  })
  it('recovers an expired lease without recreating the feed item', async () => {
    const t = await task(); await subscribe('e1', 'lease'); await create(t.id); await triggerTaskReminders(db(), due)
    await db().update(taskReminderPushes).set({ state: 'sending', attempts: 1, leaseUntil: new Date(due.getTime() + 120_000) })
    await deliverPersonalReminderPushes(db(), config, undefined, due); expect(webpush.sendNotification).not.toHaveBeenCalled()
    await deliverPersonalReminderPushes(db(), config, undefined, new Date(due.getTime() + 121_000))
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1); expect(await personal()).toHaveLength(1)
    expect((await db().select().from(taskReminderPushes))[0]!.state).toBe('sent')
  })
  it('removes a gone subscription, expires old queued work and retains the personal feed in both cases', async () => {
    const t = await task(); await subscribe('e1', 'gone'); await create(t.id); await triggerTaskReminders(db(), due)
    webpush.sendNotification.mockRejectedValue({ statusCode: 410 })
    await deliverPersonalReminderPushes(db(), config, undefined, due)
    expect(await db().select().from(pushSubscriptions)).toEqual([])
    expect((await personal())[0]!.deliveredAt).not.toBeNull()
    await subscribe('e1', 'old'); const next = await create(t.id); await triggerTaskReminders(db(), due)
    webpush.sendNotification.mockClear()
    await deliverPersonalReminderPushes(db(), config, undefined, new Date(due.getTime() + 86_400_001))
    expect(webpush.sendNotification).not.toHaveBeenCalled()
    expect((await db().select().from(taskReminderPushes).where(eq(taskReminderPushes.reminderId, next.id)))[0]!.state).toBe('skipped')
    expect(await personal()).toHaveLength(2)
  })
  it('suppresses a queued send after submission and safely clips multibyte push text while keeping the full private feed text', async () => {
    const t = await task(); await subscribe('e1', 'unicode'); const comment = 'Я'.repeat(2000); await create(t.id, 'e1', comment); await triggerTaskReminders(db(), due)
    await deliverPersonalReminderPushes(db(), config, undefined, due)
    const payload = webpush.sendNotification.mock.calls[0]![1] as string
    expect(Buffer.byteLength(payload)).toBeLessThan(3800); expect(payload).toContain('…')
    expect(String((await personal())[0]!.payload.body)).toContain(comment)
    const next = await create(t.id); await triggerTaskReminders(db(), due)
    await taskService.transition(await actor('e1'), t.id, { to: 'done' })
    await deliverPersonalReminderPushes(db(), config, undefined, due)
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1)
    expect((await db().select().from(taskReminderPushes).where(eq(taskReminderPushes.reminderId, next.id)))[0]!.state).toBe('skipped')
  })
  it.each([
    { label: 'quotes', comment: '"'.repeat(2000) },
    { label: 'backslashes', comment: '\\'.repeat(2000) },
    { label: 'newlines', comment: `x${'\n'.repeat(1998)}x` },
    { label: 'control characters', comment: '\u0001'.repeat(2000) },
  ])('bounds serialized push bytes for $label and retains the full private note', async ({ comment }) => {
    const t = await task(); await subscribe('e1', 'escaped'); await create(t.id, 'e1', comment); await triggerTaskReminders(db(), due)
    webpush.sendNotification.mockImplementation(async (_sub: unknown, payload: string) => {
      if (Buffer.byteLength(payload, 'utf8') >= 3500) throw { statusCode: 413 }
      return { statusCode: 201 }
    })
    await deliverPersonalReminderPushes(db(), config, undefined, due)
    const payload = webpush.sendNotification.mock.calls[0]![1] as string
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThan(3500)
    expect(JSON.parse(payload).body).toContain('…')
    expect(String((await personal())[0]!.payload.body)).toContain(comment)
    expect((await db().select().from(taskReminderPushes))[0]!.state).toBe('sent')
  })
  it('validates HTTP inputs, exposes only the caller record, and paginates without repeating a reminder', async () => {
    const t = await task()
    const route = `/api/tasks/${t.id}/reminder`
    expect((await company.call('e1', 'POST', route, { remindAt: '2099-01-14T10:30:00' })).statusCode).toBe(400)
    expect((await company.call('e1', 'POST', route, { remindAt: '2099-01-14T10:30:00Z', userId: company.ids.e2 })).statusCode).toBe(400)
    const response = await company.call('e1', 'POST', route, { remindAt: '2099-01-14T10:30:00+03:00', comment: 'HTTP personal' })
    expect(response.statusCode, response.body).toBe(201)
    const own = response.json<TaskReminderDto>()
    expect((await company.call('o', 'GET', route)).json()).toEqual({ reminder: null, canCreate: false })
    expect((await company.call('e2', 'POST', `/api/task-reminders/${own.id}/cancel`, { expectedUpdatedAt: own.updatedAt })).statusCode).toBe(404)
    const t2 = await task({ title: 'Вторая' }); await create(t2.id)
    const page1 = await service.list(await actor('e1'), { limit: 1 })
    const page2 = await service.list(await actor('e1'), { limit: 1, cursor: page1.nextCursor! })
    expect(page1.items).toHaveLength(1); expect(page2.items).toHaveLength(1)
    expect(page1.items[0]!.id).not.toBe(page2.items[0]!.id)
    expect(page2.nextCursor).toBeNull()
    await expect(service.getOwned(await actor('e1'), randomUUID())).rejects.toMatchObject({ status: 404 })
  })
})
