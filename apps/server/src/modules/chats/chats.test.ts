import { randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { MessageDto, MessagesPage, Task, TaskDetailsDto, UnreadDto, WsEvent } from '@task-manager/shared/model'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { messages, notificationPrefs, notifications, sessions, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

type Who = 'owner' | 'alpha' | 'beta' | 'gamma' | 'eps' | 'kappa' | 'zeta'
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const MINUTE = 60_000

describe.skipIf(!TEST_DATABASE_URL)('chats API', { timeout: 20_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>
  let shared: Task // alpha -> beta; gamma can't see it
  let privateTask: Task // alpha only

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    const people: Who[] = ['owner', 'alpha', 'beta', 'gamma', 'eps', 'kappa', 'zeta']
    for (const who of people) {
      const owner = who === 'owner'
      const [user] = await testDb.db
        .insert(users)
        .values({
          login: who,
          firstName: who,
          lastName: 'Тестов',
          role: owner ? 'owner' : 'member',
          isAdmin: owner,
          passwordHash: 'x',
          disabledAt: who === 'zeta' ? new Date() : null,
        })
        .returning()
      const token = randomBytes(32).toString('base64url')
      await testDb.db
        .insert(sessions)
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
    shared = await createTask('alpha', ids.beta)
    privateTask = await createTask('alpha', ids.alpha)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  // `token` is a session that is none of the people above (a test that makes its own).
  const call = (who: Who | null, method: Method, url: string, payload?: object, token?: string) =>
    app.inject({ method, url, payload, cookies: who ? { tm_session: tokens[who] } : token ? { tm_session: token } : {} })

  async function createTask(who: Who, responsibleId: string): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2026-11-20', responsibleId })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  async function post(who: Who, chatKey: string, body: string): Promise<MessageDto> {
    const response = await call(who, 'POST', `/api/chats/${chatKey}/messages`, { body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<MessageDto>()
  }

  async function page(who: Who, chatKey: string, query = ''): Promise<MessagesPage> {
    const response = await call(who, 'GET', `/api/chats/${chatKey}/messages${query}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<MessagesPage>()
  }

  async function unread(who: Who): Promise<UnreadDto> {
    const response = await call(who, 'GET', '/api/chats/unread')
    expect(response.statusCode).toBe(200)
    return response.json<UnreadDto>()
  }

  async function insertMessage(taskId: string | null, author: Who, body: string, createdAt: Date) {
    const [row] = await testDb.db.insert(messages).values({ taskId, authorId: ids[author], body, createdAt }).returning()
    return row!
  }

  it('requires a session', async () => {
    expect((await call(null, 'GET', '/api/chats/general/messages')).statusCode).toBe(401)
    expect((await call(null, 'POST', '/api/chats/general/messages', { body: 'x' })).statusCode).toBe(401)
    expect((await call(null, 'GET', '/api/chats/unread')).statusCode).toBe(401)
  })

  it('lets everyone use the general chat', async () => {
    const message = await post('alpha', 'general', '  Всем привет  ')
    expect(message).toMatchObject({
      chatKey: 'general',
      taskId: null,
      authorId: ids.alpha,
      body: 'Всем привет',
      editedAt: null,
      deleted: false,
      mentions: [],
      attachments: [],
    })
    expect((await page('gamma', 'general')).messages.map((m) => m.id)).toContain(message.id)
  })

  it('follows task visibility in task chats', async () => {
    const message = await post('beta', shared.id, 'Взял')
    expect(message).toMatchObject({ chatKey: shared.id, taskId: shared.id })
    expect((await page('owner', shared.id)).messages.map((m) => m.id)).toContain(message.id)
    expect((await page('alpha', shared.id)).messages.map((m) => m.id)).toContain(message.id)

    const attempts: [Method, string, object | undefined][] = [
      ['GET', `/api/chats/${shared.id}/messages`, undefined],
      ['POST', `/api/chats/${shared.id}/messages`, { body: 'x' }],
      ['POST', `/api/chats/${shared.id}/read`, undefined],
      ['PATCH', `/api/messages/${message.id}`, { body: 'x' }],
      ['DELETE', `/api/messages/${message.id}`, undefined],
    ]
    for (const [method, url, payload] of attempts) {
      expect((await call('gamma', method, url, payload)).statusCode, `${method} ${url}`).toBe(404)
    }
    expect((await call('alpha', 'GET', `/api/chats/${randomUUID()}/messages`)).statusCode).toBe(404)
    expect((await call('alpha', 'GET', '/api/chats/nonsense/messages')).statusCode).toBe(404)
  })

  it('validates input', async () => {
    expect((await call('alpha', 'POST', '/api/chats/general/messages', { body: '   ' })).statusCode).toBe(400)
    expect((await call('alpha', 'POST', '/api/chats/general/messages', { body: 'x'.repeat(4001) })).statusCode).toBe(400)
    expect((await call('alpha', 'GET', '/api/chats/general/messages?limit=0')).statusCode).toBe(400)
    expect((await call('alpha', 'GET', '/api/chats/general/messages?limit=101')).statusCode).toBe(400)
    expect((await call('alpha', 'GET', '/api/chats/general/messages?before=yesterday')).statusCode).toBe(400)
  })

  it('pages newest first with a `before` cursor', async () => {
    const task = await createTask('alpha', ids.alpha)
    const base = Date.now() - 60 * MINUTE
    for (let i = 0; i < 7; i++) await insertMessage(task.id, 'alpha', `#${i}`, new Date(base + i * 1000))

    const first = await page('alpha', task.id, '?limit=3')
    expect(first.messages.map((m) => m.body)).toEqual(['#6', '#5', '#4'])
    expect(first.nextBefore).not.toBeNull()
    const second = await page('alpha', task.id, `?limit=3&before=${encodeURIComponent(first.nextBefore!)}`)
    expect(second.messages.map((m) => m.body)).toEqual(['#3', '#2', '#1'])
    const third = await page('alpha', task.id, `?limit=3&before=${encodeURIComponent(second.nextBefore!)}`)
    expect(third.messages.map((m) => m.body)).toEqual(['#0'])
    expect(third.nextBefore).toBeNull()

    const all = await page('alpha', task.id)
    expect(all.messages).toHaveLength(7)
    expect(all.nextBefore).toBeNull()
  })

  it('never splits messages with the same timestamp across pages', async () => {
    const task = await createTask('alpha', ids.alpha)
    const base = Date.now() - 60 * MINUTE
    await insertMessage(task.id, 'alpha', 't1', new Date(base))
    await insertMessage(task.id, 'alpha', 't2a', new Date(base + 1000))
    await insertMessage(task.id, 'alpha', 't2b', new Date(base + 1000))
    await insertMessage(task.id, 'alpha', 't3', new Date(base + 2000))

    const seen: string[] = []
    let before: string | null = null
    do {
      const query: string = `?limit=2${before ? `&before=${encodeURIComponent(before)}` : ''}`
      const result = await page('alpha', task.id, query)
      expect(result.messages.length).toBeGreaterThan(0)
      seen.push(...result.messages.map((m) => m.body))
      before = result.nextBefore
    } while (before)
    expect(seen.sort()).toEqual(['t1', 't2a', 't2b', 't3'])
  })

  describe('edit and delete', () => {
    it('lets the author edit within 15 minutes', async () => {
      const message = await post('alpha', 'general', 'Опечатка')
      const response = await call('alpha', 'PATCH', `/api/messages/${message.id}`, { body: 'Исправлено' })
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json<MessageDto>()).toMatchObject({ id: message.id, body: 'Исправлено', deleted: false })
      expect(response.json<MessageDto>().editedAt).not.toBeNull()

      const other = await call('beta', 'PATCH', `/api/messages/${message.id}`, { body: 'Чужое' })
      expect(other.statusCode).toBe(403)
      expect(other.json()).toMatchObject({ error: 'forbidden' })
      expect((await call('beta', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(403)
    })

    it('freezes messages older than 15 minutes', async () => {
      const old = await insertMessage(null, 'alpha', 'Давнее', new Date(Date.now() - 16 * MINUTE))
      expect((await call('alpha', 'PATCH', `/api/messages/${old.id}`, { body: 'Новое' })).statusCode).toBe(403)
      expect((await call('alpha', 'DELETE', `/api/messages/${old.id}`)).statusCode).toBe(403)

      const recent = await insertMessage(null, 'alpha', 'Недавнее', new Date(Date.now() - 14 * MINUTE))
      expect((await call('alpha', 'PATCH', `/api/messages/${recent.id}`, { body: 'Поправил' })).statusCode).toBe(200)
    })

    it('keeps deleted messages in history without their text', async () => {
      const message = await post('alpha', 'general', 'Удалю')
      expect((await call('alpha', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(204)
      const listed = (await page('beta', 'general')).messages.find((m) => m.id === message.id)
      expect(listed).toMatchObject({ deleted: true, body: '', mentions: [] })
      expect((await call('alpha', 'PATCH', `/api/messages/${message.id}`, { body: 'Верну' })).statusCode).toBe(403)
      expect((await call('alpha', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(403)
    })

    it('answers 404 for unknown messages', async () => {
      expect((await call('alpha', 'PATCH', `/api/messages/${randomUUID()}`, { body: 'x' })).statusCode).toBe(404)
      expect((await call('alpha', 'DELETE', '/api/messages/nonsense')).statusCode).toBe(404)
    })
  })

  it('makes a done task chat read-only', async () => {
    const task = await createTask('alpha', ids.beta)
    const message = await post('beta', task.id, 'Готово')
    const submitted = await call('beta', 'POST', `/api/tasks/${task.id}/transition`, { to: 'done' })
    expect(submitted.statusCode, submitted.body).toBe(200)
    expect(submitted.json<Task>()).toMatchObject({ status: 'review' })
    const details = await call('alpha', 'GET', `/api/tasks/${task.id}`)
    expect(details.statusCode, details.body).toBe(200)
    const submission = details.json<TaskDetailsDto>().currentSubmission
    expect(submission).toBeTruthy()
    const done = await call('alpha', 'POST', `/api/tasks/${task.id}/review`, { action: 'accept', submissionEventId: submission!.eventId })
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json<Task>()).toMatchObject({ status: 'done' })

    const response = await call('beta', 'POST', `/api/chats/${task.id}/messages`, { body: 'Ещё' })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ error: 'forbidden' })
    expect((await call('owner', 'POST', `/api/chats/${task.id}/messages`, { body: 'Ещё' })).statusCode).toBe(403)
    expect((await call('beta', 'PATCH', `/api/messages/${message.id}`, { body: 'Правка' })).statusCode).toBe(403)
    expect((await page('beta', task.id)).messages.map((m) => m.id)).toEqual([message.id])
    expect((await call('beta', 'POST', `/api/chats/${task.id}/read`)).statusCode).toBe(204)
  })

  it('keeps mentions of active users who can see the chat', async () => {
    const message = await post('alpha', shared.id, '@Beta и @gamma, @owner. и @zeta, почта a@example.test, @nobody')
    expect(message.mentions).toEqual([ids.beta, ids.owner])
    const listed = (await page('beta', shared.id)).messages.find((m) => m.id === message.id)
    expect(listed?.mentions).toEqual([ids.beta, ids.owner])

    expect((await post('alpha', 'general', '@gamma глянь')).mentions).toEqual([ids.gamma])
    const edited = await call('alpha', 'PATCH', `/api/messages/${message.id}`, { body: 'без упоминаний' })
    expect(edited.json<MessageDto>().mentions).toEqual([])
  })

  describe('task comment notifications', { timeout: 60_000 }, () => {
    const recipients: Who[] = ['alpha', 'beta', 'eps', 'kappa']
    const notices = (taskId: string) => testDb.db.select().from(notifications).where(and(
      eq(notifications.taskId, taskId), inArray(notifications.event, ['chat_message', 'mention']),
    )).orderBy(notifications.userId)

    async function discussion(responsible: Who = 'beta'): Promise<Task> {
      const task = await createTask('alpha', ids[responsible])
      for (const [field, who] of [['coexecutors', 'eps'], ['observers', 'kappa']] as const) {
        const response = await call('alpha', 'PUT', `/api/tasks/${task.id}/${field}`, { userIds: [ids[who]] })
        expect(response.statusCode, response.body).toBe(200)
      }
      return task
    }

    it.each<Who>(['alpha', 'beta', 'eps', 'kappa', 'owner'])('notifies all direct participants except the writer %s without mentions', async (writer) => {
      const task = await discussion()
      const message = await post(writer, task.id, 'Обновление по задаче')
      const rows = await notices(task.id)
      expect(rows.map((row) => row.userId).sort()).toEqual(recipients.filter((who) => who !== writer).map((who) => ids[who]).sort())
      for (const row of rows) expect(row).toMatchObject({
        event: 'chat_message', pushMode: 'instant', dedupeKey: `chat_message:${message.id}`,
        payload: { messageId: message.id, actorId: ids[writer], body: message.body, url: `/?task=${task.id}` },
      })
      const reader = recipients.find((who) => who !== writer)!
      const feed = await call(reader, 'GET', '/api/notifications')
      expect(feed.statusCode, feed.body).toBe(200)
      expect(feed.json<{ items: { taskId: string | null; kind: string }[] }>().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: task.id, kind: 'chat_message' }),
      ]))
    })

    it('notifies a person with overlapping author and responsible roles only once', async () => {
      const task = await discussion('alpha')
      await post('eps', task.id, 'Для постановщика и наблюдателя')
      expect((await notices(task.id)).map((row) => row.userId).sort()).toEqual([ids.alpha, ids.kappa].sort())
    })

    it('sends one mention instead of a duplicate comment notice and never notifies the writer', async () => {
      const task = await discussion()
      await post('alpha', task.id, '@alpha @beta @kappa @gamma @owner посмотрите')
      const rows = await notices(task.id)
      expect(rows.map((row) => [row.userId, row.event]).sort()).toEqual([
        [ids.beta, 'mention'], [ids.kappa, 'mention'], [ids.owner, 'mention'], [ids.eps, 'chat_message'],
      ].sort())
    })

    it('does not repeat ordinary comment notices on editing but still delivers a new mention', async () => {
      const task = await discussion()
      const message = await post('alpha', task.id, 'Первый текст')
      const before = await notices(task.id)
      const edited = await call('alpha', 'PATCH', `/api/messages/${message.id}`, { body: 'Исправленный текст, @owner' })
      expect(edited.statusCode, edited.body).toBe(200)
      const after = await notices(task.id)
      const stable = ({ id, userId, payload }: (typeof before)[number]) => ({ id, userId, payload })
      expect(after.filter((row) => row.event === 'chat_message').map(stable)).toEqual(before.map(stable))
      expect(after.filter((row) => row.event === 'mention')).toMatchObject([{ userId: ids.owner }])
    })

    it('uses current participants after a coexecutor and observer are removed', async () => {
      const task = await discussion()
      for (const field of ['coexecutors', 'observers']) {
        const response = await call('alpha', 'PUT', `/api/tasks/${task.id}/${field}`, { userIds: [] })
        expect(response.statusCode, response.body).toBe(200)
      }
      await post('beta', task.id, 'После смены участников')
      expect((await notices(task.id)).map((row) => row.userId)).toEqual([ids.alpha])
    })

    it('keeps delivery preferences while showing every recipient the comment in the bell', async () => {
      const task = await discussion()
      await testDb.db.insert(notificationPrefs).values([
        { userId: ids.alpha, event: 'chat_message', channel: 'push', mode: 'off' },
        { userId: ids.beta, event: 'chat_message', channel: 'push', mode: 'digest' },
      ])
      try {
        await post('owner', task.id, 'Комментарий с разными настройками')
        const rows = await notices(task.id)
        expect(rows).toHaveLength(4)
        expect(rows.find((row) => row.userId === ids.alpha)).toMatchObject({ pushMode: 'off', deliveredAt: expect.any(Date) })
        expect(rows.find((row) => row.userId === ids.beta)).toMatchObject({ pushMode: 'digest', deliveredAt: null })
        expect(rows.find((row) => row.userId === ids.eps)).toMatchObject({ pushMode: 'instant' })
      } finally {
        await testDb.db.delete(notificationPrefs).where(and(inArray(notificationPrefs.userId, [ids.alpha, ids.beta]), eq(notificationPrefs.event, 'chat_message')))
      }
    })
  })

  it('counts unread messages from others and marks chats read', async () => {
    expect((await call('eps', 'POST', '/api/chats/general/read')).statusCode).toBe(204)
    expect((await unread('eps')).general).toBe(0)

    await post('kappa', 'general', 'раз')
    await post('kappa', 'general', 'два')
    await post('eps', 'general', 'своё не считается')
    expect((await unread('eps')).general).toBe(2)

    const task = await createTask('kappa', ids.eps)
    await post('kappa', task.id, 'один')
    const second = await post('kappa', task.id, 'два')
    await post('kappa', task.id, 'три')
    await post('eps', task.id, 'ответ')
    expect((await unread('eps')).tasks[task.id]).toBe(3)
    expect((await unread('kappa')).tasks[task.id]).toBe(1)
    expect((await unread('gamma')).tasks[task.id]).toBeUndefined()
    // The owner sees every task, so its chats count too.
    expect((await unread('owner')).tasks[task.id]).toBe(4)

    expect((await call('kappa', 'DELETE', `/api/messages/${second.id}`)).statusCode).toBe(204)
    expect((await unread('eps')).tasks[task.id]).toBe(2)

    expect((await call('eps', 'POST', `/api/chats/${task.id}/read`)).statusCode).toBe(204)
    expect((await call('eps', 'POST', '/api/chats/general/read')).statusCode).toBe(204)
    const after = await unread('eps')
    expect(after.general).toBe(0)
    expect(after.tasks[task.id]).toBeUndefined()

    await post('kappa', task.id, 'новое')
    expect((await unread('eps')).tasks[task.id]).toBe(1)
  })

  it('counts the chat of a parent for whoever works on its subtask, and none of a task one does not see', async () => {
    const parent = await createTask('kappa', ids.kappa)
    const made = await call('kappa', 'POST', '/api/tasks', { title: 'Подзадача', dueDate: '2026-11-20', responsibleId: ids.eps, parentId: parent.id })
    expect(made.statusCode, made.body).toBe(201)
    const subtask = made.json<Task>()
    await post('kappa', parent.id, 'в задаче')
    await post('kappa', subtask.id, 'в подзадаче')
    const eps = await unread('eps')
    expect([eps.tasks[parent.id], eps.tasks[subtask.id]]).toEqual([1, 1])
    const gamma = await unread('gamma')
    expect([gamma.tasks[parent.id], gamma.tasks[subtask.id]]).toEqual([undefined, undefined])
  })

  describe('websocket', () => {
    let base: string

    beforeAll(async () => {
      await app.listen({ port: 0, host: '127.0.0.1' })
      base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`
    })

    /** Opens a socket for `who` and buffers its frames from the first moment. `?v=2` speaks the protocol of «Долг» 16; without it, the old one. */
    async function connect(who: Who, query = '') {
      const socket = new WebSocket(base + query, { headers: { cookie: `tm_session=${tokens[who]}` } })
      const frames: WsEvent[] = []
      const waiters: ((event: WsEvent) => void)[] = []
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as WsEvent
        // The bell's frames are covered in notifications.test.ts; here only chat and task frames count.
        if (event.type === 'notifications.changed') return
        const waiter = waiters.shift()
        if (waiter) waiter(event)
        else frames.push(event)
      })
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve())
        socket.once('error', reject)
      })
      const next = () =>
        new Promise<WsEvent>((resolve, reject) => {
          const queued = frames.shift()
          if (queued) return resolve(queued)
          const timer = setTimeout(() => reject(new Error(`no frame for ${who}`)), 5000)
          waiters.push((event) => {
            clearTimeout(timer)
            resolve(event)
          })
        })
      return { socket, next }
    }

    it('refuses the upgrade without a session', async () => {
      const socket = new WebSocket(base)
      const status = await new Promise<number>((resolve, reject) => {
        socket.once('unexpected-response', (request, response) => {
          resolve(response.statusCode ?? 0)
          // With this listener set, ws leaves the refused handshake to us.
          request.destroy()
        })
        socket.once('error', () => {})
        socket.once('open', () => reject(new Error('opened without a session')))
      })
      expect(status).toBe(401)
    })

    it('pushes events only to users who can see the chat', async () => {
      const beta = await connect('beta')
      const gamma = await connect('gamma')
      try {
        // Only Beta is a recipient of the shared task's new attention; Gamma sees neither private task activity nor its IDs.
        await post('alpha', privateTask.id, 'не для беты')
        const forBeta = await post('alpha', shared.id, 'для беты')
        const forAll = await post('alpha', 'general', 'для всех')

        expect(await beta.next()).toEqual({ type: 'task.attention.changed' })
        expect(await beta.next()).toEqual({ type: 'message.created', message: forBeta })
        expect(await beta.next()).toEqual({ type: 'message.created', message: forAll })
        expect(await gamma.next()).toEqual({ type: 'message.created', message: forAll })

        const edited = await call('alpha', 'PATCH', `/api/messages/${forBeta.id}`, { body: 'для беты, исправлено' })
        expect(await beta.next()).toEqual({ type: 'message.updated', message: edited.json<MessageDto>() })

        await call('alpha', 'DELETE', `/api/messages/${forAll.id}`)
        expect(await gamma.next()).toMatchObject({ type: 'message.deleted', message: { id: forAll.id, deleted: true, body: '' } })
        expect((await beta.next()).type).toBe('message.deleted')

        await call('beta', 'POST', `/api/chats/${shared.id}/read`)
        expect(await beta.next()).toEqual({ type: 'chat.read', chatKey: shared.id, userId: ids.beta })
      } finally {
        beta.socket.close()
        gamma.socket.close()
      }
    })

    it('closes the channel of the session that signs out, and every channel on «Выйти на всех устройствах»', async () => {
      // Two sessions of one person (a laptop and a phone), a channel of its own on each.
      const [person] = await testDb.db.insert(users).values({ login: 'two.sessions', firstName: 'Две', lastName: 'Сессии', passwordHash: 'x' }).returning()
      const signIn = async () => {
        const token = randomBytes(32).toString('base64url')
        await testDb.db.insert(sessions).values({ userId: person!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
        return token
      }
      const open = async (token: string) => {
        const socket = new WebSocket(base, { headers: { cookie: `tm_session=${token}` } })
        const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
        await new Promise<void>((resolve, reject) => {
          socket.once('open', () => resolve())
          socket.once('error', reject)
        })
        return { socket, closed }
      }
      // How a channel ended, or a word if it did not within `ms`: a channel kept open fails the test, it does not hang it.
      const within = (closed: Promise<number>, ms: number, word: string) => Promise.race([closed, new Promise<string>((resolve) => setTimeout(resolve, ms, word))])
      const laptopToken = await signIn()
      const phoneToken = await signIn()
      const laptop = await open(laptopToken)
      const phone = await open(phoneToken)
      try {
        const out = await call(null, 'POST', '/api/auth/logout', undefined, laptopToken)
        expect(out.statusCode).toBe(204)
        expect(await within(laptop.closed, 5000, 'laptop is still open'), 'the channel of the session that signed out').toBe(4401)
        // The phone’s session is alive, and so is its channel.
        expect(await within(phone.closed, 300, 'open')).toBe('open')

        const all = await call(null, 'POST', '/api/auth/logout-all', undefined, phoneToken)
        expect(all.statusCode).toBe(204)
        expect(await within(phone.closed, 5000, 'phone is still open'), 'every channel of the person').toBe(4401)
      } finally {
        laptop.socket.close()
        phone.socket.close()
      }
    })

    it('tells task viewers about changes with the task itself, and whoever is affected by a change of participants to load the list again', async () => {
      const beta = await connect('beta', '?v=2')
      const gamma = await connect('gamma', '?v=2')
      try {
        const task = await createTask('alpha', ids.beta)
        expect(await beta.next()).toEqual({ type: 'task.changed', taskId: task.id, task })

        // Neither of them sees the private task, so this one reaches nobody.
        const hidden = await call('alpha', 'PATCH', `/api/tasks/${privateTask.id}`, { title: 'Личное' })
        expect(hidden.statusCode, hidden.body).toBe(200)

        // A new responsible changes who sees the task: beta, who saw it, and gamma, who sees it now, load the list again.
        const moved = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.gamma })
        expect(moved.statusCode, moved.body).toBe(200)
        expect(await beta.next()).toEqual({ type: 'tasks.resync' })
        expect(await gamma.next()).toEqual({ type: 'tasks.resync' })

        // A subtask makes a new participant of the parent’s family: everyone who sees the parent loads the list again.
        const sub = await call('gamma', 'POST', '/api/tasks', {
          title: 'Подзадача',
          dueDate: '2026-11-20',
          responsibleId: ids.gamma,
          parentId: task.id,
        })
        expect(sub.statusCode, sub.body).toBe(201)
        expect(await gamma.next()).toEqual({ type: 'tasks.resync' })

        // And a change that moves nobody is the task: the subtask, and the parent whose progress counts it.
        const done = await call('gamma', 'POST', `/api/tasks/${sub.json<Task>().id}/transition`, { to: 'done' })
        expect(done.statusCode, done.body).toBe(200)
        expect(await gamma.next()).toMatchObject({ type: 'task.changed', taskId: sub.json<Task>().id, task: { status: 'done' } })
        expect(await gamma.next()).toMatchObject({ type: 'task.changed', taskId: task.id, task: { subtasks: { done: 1, total: 1 } } })
      } finally {
        beta.socket.close()
        gamma.socket.close()
      }
    })

    it('gives an app that did not ask for ?v=2 the events it knows: the id of a changed task, and directory.changed to load the list again', async () => {
      const beta = await connect('beta')
      const gamma = await connect('gamma')
      try {
        const task = await createTask('alpha', ids.beta)
        expect(await beta.next()).toEqual({ type: 'task.changed', taskId: task.id })

        const hidden = await call('alpha', 'PATCH', `/api/tasks/${privateTask.id}`, { title: 'Личное' })
        expect(hidden.statusCode, hidden.body).toBe(200)

        const moved = await call('alpha', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: ids.gamma })
        expect(moved.statusCode, moved.body).toBe(200)
        expect(await beta.next()).toEqual({ type: 'directory.changed' })
        expect(await gamma.next()).toEqual({ type: 'directory.changed' })

        const sub = await call('gamma', 'POST', '/api/tasks', {
          title: 'Подзадача',
          dueDate: '2026-11-20',
          responsibleId: ids.gamma,
          parentId: task.id,
        })
        expect(sub.statusCode, sub.body).toBe(201)
        expect(await gamma.next()).toEqual({ type: 'directory.changed' })

        const done = await call('gamma', 'POST', `/api/tasks/${sub.json<Task>().id}/transition`, { to: 'done' })
        expect(done.statusCode, done.body).toBe(200)
        expect(await gamma.next()).toEqual({ type: 'task.changed', taskId: sub.json<Task>().id })
        expect(await gamma.next()).toEqual({ type: 'task.changed', taskId: task.id })
      } finally {
        beta.socket.close()
        gamma.socket.close()
      }
    })
  })
})
