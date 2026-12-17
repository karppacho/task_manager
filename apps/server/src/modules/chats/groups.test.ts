import { randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { ChatDto, MessageDto, MessagesPage, Task, UnreadDto, WsEvent } from '@task-manager/shared/model'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { notifications, sessions, users } from '../../db/schema'
import { chatMessageText, newMessagesText } from '../notifications/format'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

type Who = 'owner' | 'adm' | 'amy' | 'bob' | 'cat' | 'dan' | 'off'
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

describe.skipIf(!TEST_DATABASE_URL)('group and direct chats', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    for (const who of ['owner', 'adm', 'amy', 'bob', 'cat', 'dan', 'off'] as Who[]) {
      const [user] = await testDb.db
        .insert(users)
        .values({
          login: who,
          firstName: who,
          lastName: 'Тестов',
          role: who === 'owner' ? 'owner' : 'member',
          isAdmin: who === 'owner' || who === 'adm',
          passwordHash: 'x',
          disabledAt: who === 'off' ? new Date() : null,
        })
        .returning()
      const token = randomBytes(32).toString('base64url')
      await testDb.db
        .insert(sessions)
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const call = (who: Who, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] } })

  async function group(who: Who, title: string, members: Who[]): Promise<ChatDto> {
    const response = await call(who, 'POST', '/api/chats', { title, memberIds: members.map((m) => ids[m]) })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<ChatDto>()
  }

  async function say(who: Who, chatId: string, body: string, expected = 201): Promise<MessageDto> {
    const response = await call(who, 'POST', `/api/chats/${chatId}/messages`, { body })
    expect(response.statusCode, response.body).toBe(expected)
    return response.json<MessageDto>()
  }

  const messagesOf = async (who: Who, chatKey: string) =>
    (await call(who, 'GET', `/api/chats/${chatKey}/messages`)).json<MessagesPage>().messages.map((m) => m.body)

  const unread = async (who: Who) => (await call(who, 'GET', '/api/chats/unread')).json<UnreadDto>()

  const feed = (who: Who, chatId: string, event = 'chat_message') =>
    testDb.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, ids[who]), eq(notifications.chatId, chatId), eq(notifications.event, event)))

  describe('groups', () => {
    it('needs a name, and only active people', async () => {
      expect((await call('amy', 'POST', '/api/chats', { title: '   ', memberIds: [] })).statusCode).toBe(400)
      expect((await call('amy', 'POST', '/api/chats', { memberIds: [] })).statusCode).toBe(400)
      expect((await call('amy', 'POST', '/api/chats', { title: 'Х', memberIds: [ids.off] })).statusCode).toBe(400)
      expect((await call('amy', 'POST', '/api/chats', { title: 'Х', memberIds: [randomUUID()] })).statusCode).toBe(400)
    })

    it('shows a group to its members only, with the right actions', async () => {
      const chat = await group('amy', 'Склад', ['bob'])
      expect(chat).toMatchObject({ kind: 'group', title: 'Склад', createdBy: ids.amy, closedAt: null, deletedAt: null, lastMessage: null })
      expect([...chat.memberIds].sort()).toEqual([ids.amy, ids.bob].sort())
      expect(chat.allowed).toEqual({ write: true, manage: true, leave: true, restore: false })

      const forBob = (await call('bob', 'GET', `/api/chats/${chat.id}`)).json<ChatDto>()
      expect(forBob.allowed).toEqual({ write: true, manage: false, leave: true, restore: false })

      expect((await call('dan', 'GET', `/api/chats/${chat.id}`)).statusCode).toBe(404)
      expect((await call('dan', 'GET', `/api/chats/${chat.id}/messages`)).statusCode).toBe(404)
      expect((await call('dan', 'POST', `/api/chats/${chat.id}/messages`, { body: 'я тут' })).statusCode).toBe(404)
      // Not even an admin sees a group they are not in.
      expect((await call('adm', 'GET', `/api/chats/${chat.id}`)).statusCode).toBe(404)
      expect((await call('adm', 'PATCH', `/api/chats/${chat.id}`, { title: 'Взлом' })).statusCode).toBe(404)
      expect((await call('dan', 'GET', '/api/chats')).json<ChatDto[]>().map((c) => c.id)).not.toContain(chat.id)
      expect((await call('bob', 'GET', '/api/chats')).json<ChatDto[]>().map((c) => c.id)).toContain(chat.id)
    })

    it('is managed by the creator or an admin who is a member', async () => {
      const chat = await group('amy', 'Управление', ['bob', 'adm'])
      const url = `/api/chats/${chat.id}`
      expect((await call('bob', 'PATCH', url, { title: 'Моё' })).statusCode).toBe(403)
      expect((await call('bob', 'POST', `${url}/members`, { userIds: [ids.cat] })).statusCode).toBe(403)
      expect((await call('bob', 'DELETE', `${url}/members/${ids.amy}`)).statusCode).toBe(403)
      expect((await call('bob', 'POST', `${url}/close`)).statusCode).toBe(403)
      expect((await call('bob', 'DELETE', url)).statusCode).toBe(403)

      const renamed = await call('amy', 'PATCH', url, { title: '  Новое имя ' })
      expect(renamed.json<ChatDto>().title).toBe('Новое имя')
      expect((await call('amy', 'PATCH', url, { title: '' })).statusCode).toBe(400)

      const byAdmin = await call('adm', 'POST', `${url}/members`, { userIds: [ids.cat] })
      expect(byAdmin.statusCode, byAdmin.body).toBe(200)
      expect(byAdmin.json<ChatDto>().memberIds).toContain(ids.cat)
      expect(byAdmin.json<ChatDto>().allowed.manage).toBe(true)
      expect((await call('adm', 'POST', `${url}/members`, { userIds: [ids.off] })).statusCode).toBe(400)
    })

    it('lets a member leave; a removed member loses access, a returned one sees the history', async () => {
      const chat = await group('amy', 'Уходят', ['bob', 'cat'])
      const url = `/api/chats/${chat.id}`
      await say('amy', chat.id, 'до ухода')

      expect((await call('cat', 'DELETE', `${url}/members/${ids.cat}`)).statusCode).toBe(204)
      expect((await call('cat', 'GET', url)).statusCode).toBe(404)
      expect((await call('cat', 'GET', `${url}/messages`)).statusCode).toBe(404)

      expect((await call('amy', 'DELETE', `${url}/members/${ids.bob}`)).statusCode).toBe(204)
      expect((await call('bob', 'GET', url)).statusCode).toBe(404)
      expect((await call('amy', 'DELETE', `${url}/members/${ids.bob}`)).statusCode).toBe(404)
      await say('amy', chat.id, 'пока bob снаружи')

      const back = await call('amy', 'POST', `${url}/members`, { userIds: [ids.bob] })
      expect(back.json<ChatDto>().memberIds).toContain(ids.bob)
      expect(await messagesOf('bob', chat.id)).toEqual(['пока bob снаружи', 'до ухода'])
      // The creator may leave too.
      expect((await call('amy', 'DELETE', `${url}/members/${ids.amy}`)).statusCode).toBe(204)
      expect((await call('amy', 'GET', url)).statusCode).toBe(404)
    })

    it('reads but does not write once closed', async () => {
      const chat = await group('amy', 'Закрытый', ['bob'])
      await say('bob', chat.id, 'последнее слово')
      const closed = await call('amy', 'POST', `/api/chats/${chat.id}/close`)
      expect(closed.json<ChatDto>()).toMatchObject({ allowed: { write: false, manage: true } })
      expect(closed.json<ChatDto>().closedAt).not.toBeNull()

      expect(await messagesOf('bob', chat.id)).toEqual(['последнее слово'])
      const refused = await call('bob', 'POST', `/api/chats/${chat.id}/messages`, { body: 'ещё' })
      expect(refused.statusCode).toBe(403)
      expect(refused.json().message).toMatch(/закрыт/)
      const own = await call('bob', 'GET', `/api/chats/${chat.id}/messages`)
      const message = own.json<MessagesPage>().messages[0]!
      expect((await call('bob', 'PATCH', `/api/messages/${message.id}`, { body: 'правка' })).statusCode).toBe(403)
      expect((await call('bob', 'GET', `/api/chats/${chat.id}`)).json<ChatDto>().allowed.write).toBe(false)

      // Opened again by those who may close it; a plain member may not.
      expect((await call('bob', 'POST', `/api/chats/${chat.id}/reopen`)).statusCode).toBe(403)
      const reopened = await call('amy', 'POST', `/api/chats/${chat.id}/reopen`)
      expect(reopened.statusCode).toBe(200)
      expect(reopened.json<ChatDto>()).toMatchObject({ closedAt: null, allowed: { write: true } })
      expect((await call('bob', 'POST', `/api/chats/${chat.id}/messages`, { body: 'снова пишем' })).statusCode).toBe(201)
    })

    it('lists the latest activity first, with the last message cut to 200 characters', async () => {
      const older = await group('dan', 'Старый', ['cat'])
      const newer = await group('dan', 'Новый', ['cat'])
      await say('dan', older.id, 'x'.repeat(300))
      const list = (await call('cat', 'GET', '/api/chats')).json<ChatDto[]>().filter((c) => [older.id, newer.id].includes(c.id))
      expect(list.map((c) => c.id)).toEqual([older.id, newer.id])
      expect(list[0]!.lastMessage).toMatchObject({ authorId: ids.dan, body: 'x'.repeat(200) })
      const last = await say('cat', newer.id, 'свежее')
      const again = (await call('cat', 'GET', '/api/chats')).json<ChatDto[]>().filter((c) => [older.id, newer.id].includes(c.id))
      expect(again.map((c) => c.id)).toEqual([newer.id, older.id])
      // A deleted message is not "last".
      await call('cat', 'DELETE', `/api/messages/${last.id}`)
      expect((await call('cat', 'GET', `/api/chats/${newer.id}`)).json<ChatDto>().lastMessage).toBeNull()
    })

    it('deletes softly: gone for everyone, an admin restores it with the history', async () => {
      const chat = await group('amy', 'Удаляемый', ['bob', 'adm'])
      const url = `/api/chats/${chat.id}`
      await say('bob', chat.id, 'история')

      expect((await call('bob', 'DELETE', url)).statusCode).toBe(403)
      expect((await call('amy', 'DELETE', url)).statusCode).toBe(204)
      for (const who of ['amy', 'bob', 'adm'] as Who[]) {
        expect((await call(who, 'GET', url)).statusCode).toBe(404)
        expect((await call(who, 'GET', '/api/chats')).json<ChatDto[]>().map((c) => c.id)).not.toContain(chat.id)
      }
      expect((await call('amy', 'GET', `${url}/messages`)).statusCode).toBe(404)

      expect((await call('amy', 'GET', '/api/chats/deleted')).statusCode).toBe(403)
      expect((await call('amy', 'POST', `${url}/restore`)).statusCode).toBe(403)
      const deleted = (await call('owner', 'GET', '/api/chats/deleted')).json<ChatDto[]>()
      const found = deleted.find((c) => c.id === chat.id)!
      expect(found).toMatchObject({ title: 'Удаляемый', lastMessage: null, allowed: { restore: true, write: false } })
      expect(found.deletedAt).not.toBeNull()

      const restored = await call('owner', 'POST', `${url}/restore`)
      expect(restored.statusCode, restored.body).toBe(200)
      expect(await messagesOf('bob', chat.id)).toEqual(['история'])
      expect((await call('owner', 'GET', '/api/chats/deleted')).json<ChatDto[]>().map((c) => c.id)).not.toContain(chat.id)
      expect((await call('owner', 'POST', `${url}/restore`)).statusCode).toBe(404)
    })
  })

  describe('direct chats', () => {
    it('is one chat per pair, whoever opens it', async () => {
      const first = await call('amy', 'POST', '/api/chats/direct', { userId: ids.bob })
      expect(first.statusCode, first.body).toBe(200)
      const chat = first.json<ChatDto>()
      expect(chat).toMatchObject({ kind: 'direct', title: null })
      expect([...chat.memberIds].sort()).toEqual([ids.amy, ids.bob].sort())
      expect(chat.allowed).toEqual({ write: true, manage: false, leave: false, restore: false })

      const back = (await call('bob', 'POST', '/api/chats/direct', { userId: ids.amy })).json<ChatDto>()
      expect(back.id).toBe(chat.id)
      // Even two at once end in one chat.
      const race = await Promise.all([
        call('cat', 'POST', '/api/chats/direct', { userId: ids.dan }),
        call('dan', 'POST', '/api/chats/direct', { userId: ids.cat }),
      ])
      expect(race.map((r) => r.statusCode)).toEqual([200, 200])
      expect(new Set(race.map((r) => r.json<ChatDto>().id)).size).toBe(1)
    })

    it('refuses oneself and a disabled person; a third person sees nothing', async () => {
      expect((await call('amy', 'POST', '/api/chats/direct', { userId: ids.amy })).statusCode).toBe(400)
      expect((await call('amy', 'POST', '/api/chats/direct', { userId: ids.off })).statusCode).toBe(400)
      expect((await call('amy', 'POST', '/api/chats/direct', { userId: randomUUID() })).statusCode).toBe(400)
      const chat = (await call('amy', 'POST', '/api/chats/direct', { userId: ids.owner })).json<ChatDto>()
      expect((await call('dan', 'GET', `/api/chats/${chat.id}`)).statusCode).toBe(404)
      expect((await call('adm', 'GET', `/api/chats/${chat.id}/messages`)).statusCode).toBe(404)
    })

    it('is never renamed, closed, deleted or left', async () => {
      const chat = (await call('amy', 'POST', '/api/chats/direct', { userId: ids.cat })).json<ChatDto>()
      const url = `/api/chats/${chat.id}`
      expect((await call('amy', 'PATCH', url, { title: 'Имя' })).statusCode).toBe(403)
      expect((await call('amy', 'POST', `${url}/close`)).statusCode).toBe(403)
      expect((await call('amy', 'DELETE', url)).statusCode).toBe(403)
      expect((await call('amy', 'DELETE', `${url}/members/${ids.amy}`)).statusCode).toBe(403)
      expect((await call('amy', 'POST', `${url}/members`, { userIds: [ids.dan] })).statusCode).toBe(403)
      expect((await call('owner', 'POST', `${url}/restore`)).statusCode).toBe(404)
      expect((await call('amy', 'GET', url)).json<ChatDto>().closedAt).toBeNull()
    })

    it('turns read-only when the other person is disabled', async () => {
      const [temp] = await testDb.db
        .insert(users)
        .values({ login: 'temp', firstName: 'temp', lastName: 'Тестов', role: 'member', passwordHash: 'x' })
        .returning()
      const chat = (await call('amy', 'POST', '/api/chats/direct', { userId: temp!.id })).json<ChatDto>()
      await say('amy', chat.id, 'пока жив')
      await testDb.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, temp!.id))
      expect((await call('amy', 'GET', `/api/chats/${chat.id}`)).json<ChatDto>().allowed.write).toBe(false)
      await say('amy', chat.id, 'эхо', 403)
      expect(await messagesOf('amy', chat.id)).toEqual(['пока жив'])
    })
  })

  describe('isolation from the other chats', () => {
    it('keeps group messages out of the general chat, task search and comment counts', async () => {
      const chat = await group('amy', 'Секреты', ['bob'])
      await say('amy', chat.id, 'ультрасекретноеслово')
      expect(await messagesOf('dan', 'general')).not.toContain('ультрасекретноеслово')
      expect(await messagesOf('amy', 'general')).not.toContain('ультрасекретноеслово')

      const created = await call('amy', 'POST', '/api/tasks', { title: 'Обычная', dueDate: '2026-11-20', responsibleId: ids.bob })
      const task = created.json<Task>()
      const search = (q: string) => call('amy', 'GET', `/api/tasks/search?q=${encodeURIComponent(q)}`).then((r) => r.json<{ taskIds: string[] }>().taskIds)
      expect(await search('ультрасекретноеслово')).toEqual([])
      // The same word in the task's own chat is found, and counted as a comment.
      await say('amy', task.id, 'ультрасекретноеслово')
      expect(await search('ультрасекретноеслово')).toEqual([task.id])
      expect((await call('amy', 'GET', `/api/tasks/${task.id}`)).json<{ task: Task }>().task.commentCount).toBe(1)
    })
  })

  describe('unread', () => {
    it('counts the messages of others in chats the viewer is in', async () => {
      const chat = await group('amy', 'Счётчик', ['bob'])
      await say('amy', chat.id, 'раз')
      await say('amy', chat.id, 'два')
      await say('bob', chat.id, 'свой')
      expect((await unread('bob')).chats[chat.id]).toBe(2)
      expect((await unread('amy')).chats[chat.id]).toBe(1)
      expect((await unread('dan')).chats[chat.id]).toBeUndefined()

      expect((await call('bob', 'POST', `/api/chats/${chat.id}/read`)).statusCode).toBe(204)
      expect((await unread('bob')).chats[chat.id]).toBeUndefined()
      await say('amy', chat.id, 'три')
      expect((await unread('bob')).chats[chat.id]).toBe(1)

      // Not counted any more once removed, or when the chat is deleted.
      await call('amy', 'DELETE', `/api/chats/${chat.id}/members/${ids.bob}`)
      expect((await unread('bob')).chats[chat.id]).toBeUndefined()
      await call('amy', 'DELETE', `/api/chats/${chat.id}`)
      expect((await unread('amy')).chats[chat.id]).toBeUndefined()
      // And the general/task counters do not include them.
      expect((await unread('bob')).general).toBe(0)
    })
  })

  describe('notifications', () => {
    it('notifies every other member, readable in Russian, with a link to the chat', async () => {
      const chat = await group('amy', 'Планёрка', ['bob', 'cat'])
      const message = await say('amy', chat.id, 'Собираемся в десять')
      expect(await feed('amy', chat.id)).toHaveLength(0)
      const [row] = await feed('bob', chat.id)
      expect(row).toMatchObject({
        taskId: null,
        chatId: chat.id,
        dedupeKey: `chat_message:${message.id}`,
        pushMode: 'instant',
        payload: { event: 'chat_message', title: 'Планёрка · amy Тестов', body: 'Собираемся в десять', url: `/?chat=${chat.id}` },
      })
      expect(await feed('cat', chat.id)).toHaveLength(1)
      expect(await feed('dan', chat.id)).toHaveLength(0)
    })

    it('names the author in a direct chat; a message with only files reads «Файл»', async () => {
      expect(chatMessageText('bob Тестов', null, '')).toEqual({ title: 'bob Тестов', body: 'Файл' })
      expect(chatMessageText('bob Тестов', 'Склад', '  ')).toEqual({ title: 'Склад · bob Тестов', body: 'Файл' })
      expect([1, 2, 5, 11, 21, 22].map(newMessagesText)).toEqual([
        '1 новое сообщение',
        '2 новых сообщения',
        '5 новых сообщений',
        '11 новых сообщений',
        '21 новое сообщение',
        '22 новых сообщения',
      ])
      const chat = (await call('amy', 'POST', '/api/chats/direct', { userId: ids.dan })).json<ChatDto>()
      await say('amy', chat.id, 'Привет')
      expect((await feed('dan', chat.id))[0]!.payload).toMatchObject({ title: 'amy Тестов', body: 'Привет' })
    })

    it('folds messages of one chat within 3 minutes into one notification, and starts a new one later', async () => {
      const chat = await group('amy', 'Склейка', ['bob', 'cat'])
      await say('amy', chat.id, 'раз')
      await say('cat', chat.id, 'два')
      let rows = await feed('bob', chat.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.payload).toMatchObject({ body: '2 новых сообщения', count: 2, url: `/?chat=${chat.id}` })
      await say('amy', chat.id, 'три')
      rows = await feed('bob', chat.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.payload.body).toBe('3 новых сообщения')
      // The author of the last one has only the other's message.
      expect((await feed('amy', chat.id))[0]!.payload).toMatchObject({ body: 'два' })

      await testDb.db
        .update(notifications)
        .set({ createdAt: sql`now() - interval '10 minutes'` })
        .where(and(eq(notifications.userId, ids.bob), eq(notifications.chatId, chat.id)))
      await say('amy', chat.id, 'позже')
      expect(await feed('bob', chat.id)).toHaveLength(2)
      // Another chat is not folded into this one.
      const other = await group('amy', 'Другой', ['bob'])
      await say('amy', other.id, 'там')
      expect(await feed('bob', other.id)).toHaveLength(1)
    })

    it('gives a mentioned member the mention, not a second notice; others still get the message', async () => {
      const chat = await group('amy', 'Упоминания', ['bob', 'cat', 'dan'])
      // dan is in; cat is mentioned; "off" is disabled and not a member, so nobody is notified for them.
      const message = await say('amy', chat.id, '@cat глянь, и @off тоже')
      expect(await feed('cat', chat.id, 'mention')).toMatchObject([
        { taskId: null, chatId: chat.id, dedupeKey: `mention:${message.id}`, payload: { title: 'Упоминание · amy Тестов', body: '«Упоминания»: @cat глянь, и @off тоже', url: `/?chat=${chat.id}` } },
      ])
      expect(await feed('cat', chat.id)).toHaveLength(0)
      expect(await feed('bob', chat.id)).toHaveLength(1)
      expect(await feed('bob', chat.id, 'mention')).toHaveLength(0)

      // Someone outside the chat is never notified, even when named.
      const outside = await say('amy', chat.id, 'а @owner не тут')
      expect(outside.mentions).toEqual([])
    })

    it('can be switched off per person and still lands in the feed', async () => {
      const chat = await group('amy', 'Тишина', ['bob'])
      await testDb.db.execute(
        sql`insert into notification_prefs (user_id, event, channel, mode) values (${ids.bob}, 'chat_message', 'push', 'off') on conflict (user_id, event, channel) do update set mode = 'off'`,
      )
      await say('amy', chat.id, 'тихо')
      const [row] = await feed('bob', chat.id)
      expect(row).toMatchObject({ pushMode: 'off' })
      expect(row!.deliveredAt).not.toBeNull()
      await testDb.db.execute(sql`delete from notification_prefs where user_id = ${ids.bob} and event = 'chat_message'`)
    })
  })

  describe('live', () => {
    let base: string

    beforeAll(async () => {
      await app.listen({ port: 0, host: '127.0.0.1' })
      base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`
    })

    async function connect(who: Who) {
      const socket = new WebSocket(base, { headers: { cookie: `tm_session=${tokens[who]}` } })
      const frames: WsEvent[] = []
      const waiters: ((event: WsEvent) => void)[] = []
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as WsEvent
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
      return { socket, next, pending: () => frames.length }
    }

    it('sends chat.changed to members and to the one just removed; messages only to members', async () => {
      const amy = await connect('amy')
      const bob = await connect('bob')
      const dan = await connect('dan')
      try {
        const chat = await group('amy', 'Живой', ['bob'])
        expect(await amy.next()).toEqual({ type: 'chat.changed', chatId: chat.id })
        expect(await bob.next()).toEqual({ type: 'chat.changed', chatId: chat.id })

        await call('amy', 'PATCH', `/api/chats/${chat.id}`, { title: 'Живой 2' })
        expect(await bob.next()).toEqual({ type: 'chat.changed', chatId: chat.id })
        await amy.next()

        const hello = await say('amy', chat.id, 'для своих')
        expect(await bob.next()).toEqual({ type: 'message.created', message: hello })
        await amy.next()

        await call('amy', 'DELETE', `/api/chats/${chat.id}/members/${ids.bob}`)
        expect(await bob.next()).toEqual({ type: 'chat.changed', chatId: chat.id })
        await amy.next()

        // After the removal bob hears no messages; dan (never in) heard nothing at all.
        await say('amy', chat.id, 'без боба')
        expect(await amy.next()).toMatchObject({ type: 'message.created' })
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(bob.pending()).toBe(0)
        expect(dan.pending()).toBe(0)

        await call('amy', 'POST', `/api/chats/${chat.id}/close`)
        expect(await amy.next()).toEqual({ type: 'chat.changed', chatId: chat.id })
        await call('amy', 'DELETE', `/api/chats/${chat.id}`)
        expect(await amy.next()).toEqual({ type: 'chat.changed', chatId: chat.id })
      } finally {
        amy.socket.close()
        bob.socket.close()
        dan.socket.close()
      }
    })
  })
})
