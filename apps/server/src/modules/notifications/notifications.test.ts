import { randomBytes, randomUUID } from 'node:crypto'
import { isOtherYear, type NotificationPrefDto, type NotificationsPage, type Task } from '@task-manager/shared/model'
import { and, asc, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { dueChangeRequests, notifications, pushSubscriptions, sessions, taskEvents, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { Notifier } from './dispatcher'
import { Scheduler } from './scheduler'

// The fixtures' deadlines are in 2026 while the clock is real: from 2027 on the server writes their year (isOtherYear).
const Y = isOtherYear('2026-06-01') ? ' 2026' : ''

const webpush = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }))
vi.mock('web-push', () => ({ default: webpush, ...webpush }))

type Who = 'owner' | 'alpha' | 'beta' | 'gamma'
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH'

const config = loadConfig({ NODE_ENV: 'test', VAPID_PUBLIC_KEY: 'BPublicKeyForTests', VAPID_PRIVATE_KEY: 'private-key-for-tests' })
const endpointOf = (who: Who) => `https://fcm.googleapis.com/fcm/send/${who}`

/** Pushes the mocked web-push library was asked to send, per recipient device. */
function pushesTo(who: Who): { title: string; body: string; url?: string; badge?: number }[] {
  return webpush.sendNotification.mock.calls
    .filter(([sub]) => (sub as { endpoint: string }).endpoint === endpointOf(who))
    .map(([, body]) => JSON.parse(body as string))
}

describe.skipIf(!TEST_DATABASE_URL)('notifications', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(config, { db: testDb.db })
    await app.ready()
    const people: [Who, 'owner' | 'member'][] = [
      ['owner', 'owner'],
      ['alpha', 'member'],
      ['beta', 'member'],
      ['gamma', 'member'],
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
      await testDb.db.insert(pushSubscriptions).values({ userId: user!.id, endpoint: endpointOf(who), p256dh: 'p', auth: 'a' })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  beforeEach(() => {
    webpush.sendNotification.mockReset()
    webpush.sendNotification.mockResolvedValue({ statusCode: 201 })
  })

  const call = (who: Who, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] } })

  async function create(who: Who, body: Record<string, unknown>): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2026-11-20', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  // In creation order: without it Postgres may return updated rows in any order.
  const rowsFor = (who: Who, taskId: string) =>
    testDb.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, ids[who]), eq(notifications.taskId, taskId)))
      .orderBy(asc(notifications.createdAt), asc(notifications.id))

  const feed = async (who: Who) => (await call(who, 'GET', '/api/notifications')).json<NotificationsPage>().items
  const unread = async (who: Who) => (await call(who, 'GET', '/api/notifications/unread')).json<{ count: number }>().count

  it('tells the responsible about a new task right away, never the author', async () => {
    const task = await create('alpha', { title: 'Отчёт', responsibleId: ids.beta, dueDate: '2026-11-20', dueTime: '15:00' })

    const [item] = (await feed('beta')).filter((n) => n.taskId === task.id)
    expect(item).toMatchObject({ kind: 'assigned', title: 'Новая задача · alpha Тестов', body: `«Отчёт» · срок 20 ноя${Y}, 15:00`, readAt: null })
    expect(await rowsFor('alpha', task.id)).toHaveLength(0)
    // A director's new task reaches the owner in the 18:00 digest, not as a push.
    expect(await rowsFor('owner', task.id)).toMatchObject([{ event: 'owner_activity', pushMode: 'digest', deliveredAt: null }])

    await vi.waitFor(() => expect(pushesTo('beta')).toHaveLength(1))
    expect(pushesTo('beta')[0]).toMatchObject({ title: 'Новая задача · alpha Тестов', url: `/?task=${task.id}`, badge: 1 })
    expect(pushesTo('alpha')).toHaveLength(0)
    expect(pushesTo('owner')).toHaveLength(0)
  })

  it('announces new items only to the recipient over the live channel', async () => {
    const publish = vi.spyOn(liveHub, 'publish')
    try {
      await create('alpha', { responsibleId: ids.gamma })
      const targets = publish.mock.calls.filter(([, event]) => event.type === 'notifications.changed').flatMap(([userIds]) => [...userIds])
      expect(targets).toContain(ids.gamma)
      expect(targets).not.toContain(ids.alpha)
      expect(targets).not.toContain(ids.beta)
    } finally {
      publish.mockRestore()
    }
  })

  it('reads one item or everything and keeps the unread count', async () => {
    await create('alpha', { responsibleId: ids.beta })
    const items = await feed('beta')
    expect(await unread('beta')).toBe(items.filter((n) => n.readAt === null).length)
    expect((await call('beta', 'POST', '/api/notifications/read', { ids: [items[0]!.id] })).statusCode).toBe(204)
    expect((await feed('beta'))[0]!.readAt).not.toBeNull()
    expect((await call('beta', 'POST', '/api/notifications/read', {})).statusCode).toBe(204)
    expect(await unread('beta')).toBe(0)
    // Someone else's ids are not touched.
    await call('gamma', 'POST', '/api/notifications/read', { ids: [items[1]!.id] })
    expect(await unread('gamma')).toBeGreaterThan(0)
  })

  it('reads everything about a task when it is opened', async () => {
    const first = await create('alpha', { responsibleId: ids.gamma })
    const second = await create('alpha', { responsibleId: ids.gamma })
    const before = await unread('gamma')
    await call('gamma', 'POST', '/api/notifications/read', { taskId: first.id })
    expect(await unread('gamma')).toBe(before - 1)
    expect((await feed('gamma')).find((n) => n.taskId === second.id)!.readAt).toBeNull()
  })

  it('reads the general chat items (mention, top five) when the chat is opened, not the tasks', async () => {
    const task = await create('alpha', { responsibleId: ids.gamma })
    const general = (event: 'mention' | 'top_five' | 'reminder') => ({
      userId: ids.gamma,
      event,
      taskId: null,
      payload: { title: event, body: '' },
      deliveredAt: new Date(),
    })
    const added = await testDb.db
      .insert(notifications)
      .values([general('mention'), general('top_five'), general('reminder')])
      .returning({ id: notifications.id })
    try {
      const before = await unread('gamma')
      expect((await call('gamma', 'POST', '/api/notifications/read', { general: true })).statusCode).toBe(204)
      expect(await unread('gamma')).toBe(before - 2)
      const items = await feed('gamma')
      expect(items.find((n) => n.kind === 'mention')!.readAt).not.toBeNull()
      expect(items.find((n) => n.kind === 'top_five')!.readAt).not.toBeNull()
      expect(items.find((n) => n.kind === 'reminder' && n.taskId === null)!.readAt).toBeNull()
      expect(items.find((n) => n.taskId === task.id)!.readAt).toBeNull()
    } finally {
      // Later tests count gamma's mentions.
      await testDb.db.delete(notifications).where(inArray(notifications.id, added.map((row) => row.id)))
    }
  })

  it('pages the feed newest first', async () => {
    // beta has two items by now.
    const first = (await call('beta', 'GET', '/api/notifications?limit=1')).json<NotificationsPage>()
    expect(first.items).toHaveLength(1)
    expect(first.nextBefore).not.toBeNull()
    const second = (await call('beta', 'GET', `/api/notifications?limit=1&before=${encodeURIComponent(first.nextBefore!)}`)).json<NotificationsPage>()
    expect(second.items).toHaveLength(1)
    expect(second.items[0]!.createdAt < first.items[0]!.createdAt).toBe(true)
    expect(second.nextBefore).toBeNull()
  })

  it('keeps «Не присылать» in the feed but sends no push', async () => {
    const prefs = (await call('beta', 'GET', '/api/notifications/prefs')).json<NotificationPrefDto[]>()
    expect(prefs.find((p) => p.kind === 'assigned')).toEqual({ kind: 'assigned', push: 'instant', telegram: 'off' })
    expect(prefs.some((p) => p.kind === 'owner_alert')).toBe(false)
    // A channel is required; Telegram alone is fine and leaves the push setting as it was.
    expect((await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'closed' })).statusCode).toBe(400)
    expect((await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'closed', telegram: 'instant' })).json()).toEqual({ kind: 'closed', push: 'instant', telegram: 'instant' })
    await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'closed', telegram: 'off' })
    expect((await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'owner_alert', push: 'off' })).statusCode).toBe(400)
    // Assignments and deadlines can go to the digest but never off.
    for (const kind of ['assigned', 'changed', 'due_request', 'due_decision', 'reminder', 'overdue']) {
      expect((await call('beta', 'PUT', '/api/notifications/prefs', { kind, push: 'off' })).statusCode).toBe(400)
    }
    expect((await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'assigned', push: 'digest' })).statusCode).toBe(200)
    await call('beta', 'PUT', '/api/notifications/prefs', { kind: 'assigned', push: 'instant' })

    expect((await call('alpha', 'PUT', '/api/notifications/prefs', { kind: 'closed', push: 'off' })).json()).toEqual({ kind: 'closed', push: 'off', telegram: 'off' })
    const task = await create('alpha', { responsibleId: ids.beta })
    await call('beta', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress' })
    expect((await call('owner', 'POST', `/api/tasks/${task.id}/transition`, { to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
    const [row] = (await rowsFor('alpha', task.id)).filter((n) => n.event === 'closed')
    expect(row).toMatchObject({ pushMode: 'off' })
    expect(row!.deliveredAt).not.toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 200))
    // Acceptance has its own instant setting; disabling closure must suppress only the closure push.
    expect(pushesTo('alpha')).toEqual([expect.objectContaining({ title: 'Задача принята в работу · beta Тестов' })])
    await call('alpha', 'PUT', '/api/notifications/prefs', { kind: 'closed', push: 'instant' })
  })

  it('folds changes to one task within 3 minutes into one notification and one push', async () => {
    const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-01' })
    const changed = async () => (await rowsFor('beta', task.id)).filter((n) => n.event === 'changed')

    await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-02' })
    await vi.waitFor(() => expect(pushesTo('beta').filter((p) => p.title.startsWith('Перенесён срок'))).toHaveLength(1))
    await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-03' })
    const [one] = await changed()
    expect(await changed()).toHaveLength(1)
    expect(one!.payload.body).toBe(`«Задача» · срок 1 дек${Y} → 2 дек${Y} · срок 2 дек${Y} → 3 дек${Y}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(pushesTo('beta').filter((p) => p.title.startsWith('Перенесён срок'))).toHaveLength(1)

    // Older than 3 minutes (or already read): the next change is news again.
    await testDb.db
      .update(notifications)
      .set({ createdAt: new Date(Date.now() - 4 * 60_000) })
      .where(eq(notifications.id, one!.id))
    await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2026-12-04' })
    expect(await changed()).toHaveLength(2)
  })

  it('sends a due request to the author and the answer back to the responsible', async () => {
    const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-01' })
    const request = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2026-12-10', reason: 'Ждём поставщика' })
    expect(request.statusCode, request.body).toBe(201)
    expect((await feed('alpha')).find((item) => item.taskId === task.id)).toMatchObject({ dueRequestId: request.json().id })
    expect(await rowsFor('alpha', task.id)).toMatchObject([
      { event: 'due_request', payload: { title: 'Просят перенести срок · beta Тестов', body: `«Задача» · на 10 дек${Y}: Ждём поставщика` } },
    ])
    await call('alpha', 'POST', `/api/due-requests/${request.json().id}/decide`, { approve: true })
    const decided = (await rowsFor('beta', task.id)).filter((n) => n.event === 'due_decision')
    expect(decided).toMatchObject([{ payload: { title: 'Перенос срока согласован · alpha Тестов', body: `«Задача» · новый срок 10 дек${Y}` } }])
  })

  it('resolves the latest exact event after coalescing and cannot use a captured old ref to decide a newer request', async () => {
    const task = await create('alpha', { responsibleId: ids.beta })
    const first = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-15', reason: 'Первый запрос' })
    expect(first.statusCode, first.body).toBe(201)
    const captured = (await feed('alpha')).find((item) => item.taskId === task.id)!
    expect(captured.dueRequestId).toBe(first.json().id)
    expect((await call('alpha', 'POST', `/api/due-requests/${captured.dueRequestId}/decide`, { approve: false })).statusCode).toBe(200)
    const second = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-16', reason: 'Второй запрос' })
    expect(second.statusCode, second.body).toBe(201)
    const beforeRead = await rowsFor('alpha', task.id)
    const folded = (await feed('alpha')).find((item) => item.taskId === task.id)!
    expect(folded).toMatchObject({ id: captured.id, dueRequestId: second.json().id })
    expect(beforeRead.filter((row) => row.event === 'due_request')).toHaveLength(1)
    expect(folded.body).toContain('Первый запрос')
    expect(folded.body).toContain('Второй запрос')
    // Reading resolves the immutable event without rewriting history, resetting delivery, or adding rows.
    expect(await rowsFor('alpha', task.id)).toEqual(beforeRead)
    expect((await call('alpha', 'POST', `/api/due-requests/${captured.dueRequestId}/decide`, { approve: true })).statusCode).toBe(409)
    const [pending] = await testDb.db.select().from(dueChangeRequests).where(eq(dueChangeRequests.id, second.json().id))
    expect(pending!.state).toBe('pending')
  })

  it('keeps an old read notification bound to its decided request when another request is pending', async () => {
    const task = await create('alpha', { responsibleId: ids.beta })
    const first = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-15', reason: 'Первый' })
    expect(first.statusCode, first.body).toBe(201)
    const old = (await feed('alpha')).find((item) => item.taskId === task.id)!
    await call('alpha', 'POST', '/api/notifications/read', { ids: [old.id] })
    await call('alpha', 'POST', `/api/due-requests/${first.json().id}/decide`, { approve: false })
    const second = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-16', reason: 'Следующий' })
    expect(second.statusCode, second.body).toBe(201)
    const items = (await feed('alpha')).filter((item) => item.taskId === task.id && item.kind === 'due_request')
    expect(items).toHaveLength(2)
    expect(items.find((item) => item.id === old.id)!.dueRequestId).toBe(first.json().id)
    expect(items.find((item) => item.id !== old.id)!.dueRequestId).toBe(second.json().id)
  })

  it('returns no action ref for legacy, malformed, mismatched or unrelated events instead of guessing the pending request', async () => {
    const task = await create('alpha', { responsibleId: ids.beta })
    const other = await create('alpha', { responsibleId: ids.beta })
    const request = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-15', reason: 'Точный запрос' })
    expect(request.statusCode, request.body).toBe(201)
    const [event] = await testDb.db.select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'due_change_requested')))
    const [wrongType] = await testDb.db.insert(taskEvents).values({ taskId: task.id, type: 'due_change_decided', payload: { requestId: request.json().id } }).returning()
    const [wrongTask] = await testDb.db.insert(taskEvents).values({ taskId: other.id, type: 'due_change_requested', payload: { requestId: request.json().id } }).returning()
    const [badRequest] = await testDb.db.insert(taskEvents).values({ taskId: task.id, type: 'due_change_requested', payload: { requestId: 'not-a-uuid' } }).returning()
    const [missingRequest] = await testDb.db.insert(taskEvents).values({ taskId: task.id, type: 'due_change_requested', payload: { requestId: randomUUID() } }).returning()
    const payloads = [
      {}, { requestId: request.json().id },
      { event: 'due_change_requested', eventId: 'invalid' },
      { event: 'due_change_requested', eventId: randomUUID() },
      { event: 'due_changed', eventId: event!.id },
      ...[wrongType, wrongTask, badRequest, missingRequest].map((row) => ({ event: 'due_change_requested', eventId: row!.id })),
    ]
    const legacy = await testDb.db.insert(notifications).values(payloads.map((payload) => ({
      userId: ids.alpha, taskId: task.id, event: 'due_request', payload: { ...payload, title: 'История', body: 'Старое уведомление' },
    }))).returning()
    const mismatched = await testDb.db.insert(notifications).values({ userId: ids.alpha, taskId: other.id, event: 'due_request', payload: { event: 'due_change_requested', eventId: event!.id } }).returning()
    const unrelated = await testDb.db.insert(notifications).values({ userId: ids.alpha, taskId: task.id, event: 'changed', payload: { event: 'due_change_requested', eventId: event!.id } }).returning()
    const items = await feed('alpha')
    for (const row of [...legacy, ...mismatched, ...unrelated]) expect(items.find((item) => item.id === row.id)!.dueRequestId).toBeNull()
  })

  it('hides the new ref after task access is revoked while preserving the historical notification', async () => {
    const task = await create('alpha', { responsibleId: ids.beta })
    const request = await call('beta', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-15', reason: 'Закрытая задача' })
    expect(request.statusCode, request.body).toBe(201)
    const original = (await feed('alpha')).find((item) => item.taskId === task.id)!
    expect(original.dueRequestId).toBe(request.json().id)
    await testDb.db.update(tasks).set({ authorId: ids.gamma }).where(eq(tasks.id, task.id))
    expect((await call('alpha', 'GET', `/api/tasks/${task.id}`)).statusCode).toBe(404)
    const hidden = (await feed('alpha')).find((item) => item.id === original.id)!
    expect(hidden).toEqual({ ...original, dueRequestId: null })
    expect((await call('alpha', 'POST', `/api/due-requests/${request.json().id}/decide`, { approve: false })).statusCode).toBe(404)
    // hasRight gives administrators both task visibility (right 5) and delegated due decisions (right 11).
    await testDb.db.update(users).set({ isAdmin: true }).where(eq(users.id, ids.alpha))
    try {
      expect((await feed('alpha')).find((item) => item.id === original.id)!.dueRequestId).toBe(request.json().id)
      expect((await call('alpha', 'POST', `/api/due-requests/${request.json().id}/decide`, { approve: false })).statusCode).toBe(200)
    } finally {
      await testDb.db.update(users).set({ isAdmin: false }).where(eq(users.id, ids.alpha))
    }
  })

  it('notifies @mentions only for people who see the chat, once per message', async () => {
    const task = await create('alpha', { title: 'Склад', responsibleId: ids.beta })
    const post = await call('alpha', 'POST', `/api/chats/${task.id}/messages`, { body: '@beta глянь, и @gamma тоже' })
    expect(post.statusCode).toBe(201)
    const mentions = (who: Who) =>
      testDb.db.select().from(notifications).where(and(eq(notifications.userId, ids[who]), eq(notifications.event, 'mention')))
    expect(await mentions('beta')).toMatchObject([{ taskId: task.id, payload: { title: 'Упоминание · alpha Тестов', body: '«Склад»: @beta глянь, и @gamma тоже' } }])
    expect(await mentions('gamma')).toHaveLength(0)

    await call('alpha', 'PATCH', `/api/messages/${post.json().id}`, { body: '@beta глянь ещё раз' })
    expect(await mentions('beta')).toHaveLength(1)

    await call('beta', 'POST', '/api/chats/general/messages', { body: 'Коллеги, @gamma' })
    expect(await mentions('gamma')).toMatchObject([{ taskId: null, payload: { body: 'Общий чат: Коллеги, @gamma', url: '/?chat=general' } }])
  })

  it('tells the author about a decline as a required notification, with the reason', async () => {
    const task = await create('alpha', { responsibleId: ids.beta })
    const response = await call('beta', 'POST', `/api/tasks/${task.id}/decline`, { comment: 'Нет времени' })
    expect(response.statusCode, response.body).toBe(200)
    expect((await rowsFor('alpha', task.id)).filter((n) => n.event === 'declined')).toMatchObject([
      { pushMode: 'instant', payload: { title: 'Отказ от задачи · beta Тестов', body: '«Задача» · Нет времени' } },
    ])
    expect((await feed('alpha')).find((n) => n.kind === 'declined')).toMatchObject({ taskId: task.id })
    // The decliner is the actor: never told about their own action.
    expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'declined')).toHaveLength(0)
  })

  describe('scheduler', () => {
    let notifier: Notifier
    let scheduler: Scheduler
    const at = (iso: string) => scheduler.tick(new Date(iso))

    beforeAll(() => {
      notifier = new Notifier(testDb.db, config)
      scheduler = new Scheduler(testDb.db, config, notifier)
    })

    it('reminds 5 working days ahead across the New Year holidays', async () => {
      // Tuesday 12 Jan 2027: 31 Dec and 1–8 Jan are days off, so 5 working days before it is Friday 25 Dec 2026.
      const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2027-01-12' })
      await at('2026-12-25T06:30:00Z')
      expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'reminder')).toMatchObject([
        { payload: { title: 'Срок через неделю' } },
      ])
    })

    it('reminds 5 working days and 1 working day ahead at 09:00 Moscow, once', async () => {
      // Monday 14 Dec 2026: a week ahead is Monday 7 Dec, the last working day before is Friday 11 Dec.
      const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-14' })
      const reminders = async () => (await rowsFor('beta', task.id)).filter((n) => n.event === 'reminder')

      await at('2026-12-07T05:59:00Z') // 08:59 MSK
      expect(await reminders()).toHaveLength(0)
      await at('2026-12-07T06:30:00Z')
      await at('2026-12-07T07:30:00Z')
      expect(await reminders()).toMatchObject([{ payload: { title: 'Срок через неделю', body: `«Задача» · срок 14 дек${Y}` } }])
      expect(pushesTo('beta').filter((p) => p.title === 'Срок через неделю')).toHaveLength(1)

      await at('2026-12-11T06:30:00Z')
      expect((await reminders()).map((n) => n.payload.title)).toEqual(['Срок через неделю', 'Скоро срок'])
    })

    it('marks a task overdue past its time, once, in the history and for the owner', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-14', dueTime: '15:00' })
      await at('2026-12-14T11:59:00Z')
      expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'overdue')).toHaveLength(0)

      await at('2026-12-14T12:01:00Z')
      await at('2026-12-14T12:02:00Z')
      expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'overdue')).toMatchObject([
        { pushMode: 'instant', payload: { title: 'Срок прошёл', body: `«Задача» · срок был 14 дек${Y}, 15:00` } },
      ])
      expect((await rowsFor('owner', task.id)).filter((n) => n.event === 'owner_alert')).toMatchObject([
        { payload: { title: 'Просрочена задача' } },
      ])
      const events = await testDb.db.select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_overdue')))
      expect(events).toMatchObject([{ actorId: null, payload: { dueDate: '2026-12-14', dueTime: '15:00' } }])
    })

    it('sends no reminders and no overdue notices for a declined task', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-14', dueTime: '15:00' })
      await call('beta', 'POST', `/api/tasks/${task.id}/decline`, { comment: 'Не успею' })
      await at('2026-12-07T06:30:00Z') // the 5-working-days reminder
      await at('2026-12-11T06:30:00Z') // the 1-working-day reminder
      await at('2026-12-14T12:30:00Z') // past the deadline
      expect((await rowsFor('beta', task.id)).filter((n) => ['reminder', 'overdue'].includes(n.event as string))).toHaveLength(0)
      expect((await rowsFor('owner', task.id)).filter((n) => n.event === 'owner_alert')).toHaveLength(0)
      const events = await testDb.db.select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_overdue')))
      expect(events).toHaveLength(0)
    })

    it('makes a task without a time overdue at 09:00 the next day', async () => {
      const task = await create('alpha', { responsibleId: ids.beta, dueDate: '2026-12-21' })
      await at('2026-12-22T05:59:00Z')
      expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'overdue')).toHaveLength(0)
      await at('2026-12-22T06:00:30Z')
      expect((await rowsFor('beta', task.id)).filter((n) => n.event === 'overdue')).toHaveLength(1)
    })

    it('writes one overdue notification per task when one tick finds several', async () => {
      const due = { dueDate: '2026-12-28', dueTime: '10:00' }
      const stock = await create('alpha', { title: 'Отчёт по складу', responsibleId: ids.beta, ...due })
      const purchase = await create('alpha', { title: 'Заявка на закупку', responsibleId: ids.gamma, ...due })
      const till = await create('alpha', { title: 'Сверка кассы', responsibleId: ids.beta, ...due })
      await at('2026-12-28T12:00:00Z') // 15:00 MSK

      // The owner gets a separate alert per task: its own taskId, title, dedupe key and only its own person.
      const alerts = async (task: Task) => (await rowsFor('owner', task.id)).filter((n) => n.event === 'owner_alert')
      expect(await alerts(stock)).toMatchObject([
        { payload: { title: 'Просрочена задача', body: `«Отчёт по складу» · ответственный beta Тестов, срок был 28 дек${Y}, 10:00` } },
      ])
      expect(await alerts(purchase)).toMatchObject([
        { payload: { title: 'Просрочена задача', body: `«Заявка на закупку» · ответственный gamma Тестов, срок был 28 дек${Y}, 10:00` } },
      ])
      expect(await alerts(till)).toMatchObject([
        { payload: { title: 'Просрочена задача', body: `«Сверка кассы» · ответственный beta Тестов, срок был 28 дек${Y}, 10:00` } },
      ])
      const all = await testDb.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, ids.owner), eq(notifications.event, 'owner_alert'), inArray(notifications.taskId, [stock.id, purchase.id, till.id])))
      expect(new Set(all.map((n) => n.taskId)).size).toBe(3)
      expect(new Set(all.map((n) => n.dedupeKey)).size).toBe(3)

      // A responsible with two overdue tasks gets two notifications, one per task.
      const overdue = async (who: Who, task: Task) => (await rowsFor(who, task.id)).filter((n) => n.event === 'overdue')
      expect(await overdue('beta', stock)).toMatchObject([{ payload: { title: 'Срок прошёл', body: `«Отчёт по складу» · срок был 28 дек${Y}, 10:00` } }])
      expect(await overdue('beta', till)).toMatchObject([{ payload: { title: 'Срок прошёл', body: `«Сверка кассы» · срок был 28 дек${Y}, 10:00` } }])
      expect(await overdue('gamma', purchase)).toMatchObject([{ payload: { title: 'Срок прошёл', body: `«Заявка на закупку» · срок был 28 дек${Y}, 10:00` } }])
    })

    it('sends the 18:00 digest once, only for rows made before it', async () => {
      const task = await create('alpha', { responsibleId: ids.alpha })
      const [row] = await rowsFor('owner', task.id)
      expect(row).toMatchObject({ event: 'owner_activity', deliveredAt: null })

      // Right at the row's creation the latest 18:00 is before it: nothing to send yet.
      await scheduler.tick(row!.createdAt)
      expect((await rowsFor('owner', task.id))[0]!.deliveredAt).toBeNull()

      const later = new Date(row!.createdAt.getTime() + 2 * 86_400_000)
      await scheduler.tick(later)
      await scheduler.tick(later)
      const digests = pushesTo('owner').filter((p) => p.title === 'Сводка за день')
      expect(digests).toHaveLength(1)
      expect(digests[0]!.body).toMatch(/^За день: \d+ нов/)
      expect(digests[0]!.url).toBe('/?notifications=1')
      expect((await rowsFor('owner', task.id))[0]!.deliveredAt).not.toBeNull()
    })
  })
})

