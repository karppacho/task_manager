import { randomBytes } from 'node:crypto'
import { NOTIFICATION_KINDS, type Task, type TaskSearchResponse } from '@task-manager/shared/model'
import { and, desc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { notificationPrefs, notifications, pushSubscriptions, sessions, taskEvents, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { taskIdsWithWords } from './service'

const webpush = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }))
vi.mock('web-push', () => ({ default: webpush, ...webpush }))

type Who = 'owner' | 'admin' | 'alpha' | 'beta' | 'gamma' | 'delta'
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const config = loadConfig({ NODE_ENV: 'test', VAPID_PUBLIC_KEY: 'BPublicKeyForTests', VAPID_PRIVATE_KEY: 'private-key-for-tests' })
const endpointOf = (who: Who) => `https://fcm.googleapis.com/fcm/send/${who}`

function pushesTo(who: Who): { title: string; body: string; url?: string }[] {
  return webpush.sendNotification.mock.calls
    .filter(([sub]) => (sub as { endpoint: string }).endpoint === endpointOf(who))
    .map(([, body]) => JSON.parse(body as string))
}

describe.skipIf(!TEST_DATABASE_URL)('ping and chat search', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(config, { db: testDb.db })
    await app.ready()
    const people: [Who, 'owner' | 'member', boolean][] = [
      ['owner', 'owner', true],
      ['admin', 'member', true],
      ['alpha', 'member', false],
      ['beta', 'member', false],
      ['gamma', 'member', false],
      ['delta', 'member', false],
    ]
    for (const [who, role, isAdmin] of people) {
      const [user] = await testDb.db
        .insert(users)
        .values({ login: who, firstName: who, lastName: 'Тестов', role, isAdmin, passwordHash: 'x' })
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

  /** alpha's task for beta, gamma is a coexecutor. */
  async function create(): Promise<Task> {
    const response = await call('alpha', 'POST', '/api/tasks', {
      title: 'Закупка',
      dueDate: '2026-11-20',
      responsibleId: ids.beta,
      coexecutorIds: [ids.gamma],
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  const ping = (who: Who, task: Task) => call(who, 'POST', `/api/tasks/${task.id}/ping`)
  const pingEvents = (task: Task) =>
    testDb.db
      .select()
      .from(taskEvents)
      .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_pinged')))
      .orderBy(desc(taskEvents.at))

  describe('ping', () => {
    it('lets the author, the owner and an admin remind', async () => {
      for (const who of ['alpha', 'owner', 'admin'] as const) {
        const task = await create()
        expect((await ping(who, task)).statusCode, who).toBe(204)
      }
    })

    it('refuses the responsible, a coexecutor and a stranger', async () => {
      const task = await create()
      expect((await ping('beta', task)).statusCode).toBe(403)
      expect((await ping('gamma', task)).statusCode).toBe(403)
      expect((await ping('delta', task)).statusCode).toBe(404)
      expect(await pingEvents(task)).toHaveLength(0)
    })

    it('refuses a finished task and a declined one', async () => {
      const finished = await create()
      expect((await call('beta', 'POST', `/api/tasks/${finished.id}/transition`, { to: 'done' })).statusCode).toBe(200)
      expect((await ping('alpha', finished)).statusCode).toBe(403)

      const declined = await create()
      expect((await call('beta', 'POST', `/api/tasks/${declined.id}/decline`, { comment: 'Не успеваю' })).statusCode).toBe(200)
      expect((await ping('alpha', declined)).statusCode).toBe(403)
    })

    it('answers 409 within the cooldown and works again after it', async () => {
      const task = await create()
      expect((await ping('alpha', task)).statusCode).toBe(204)
      const again = await ping('owner', task)
      expect(again.statusCode).toBe(409)
      expect(again.json<{ error: string; message: string }>()).toMatchObject({ error: 'conflict' })
      expect(again.json<{ message: string }>().message).toMatch(/^Уже напоминали в \d{2}:\d{2}$/)
      // When it may be repeated, for «Можно снова в …» and the assistants.
      const { retryAfterMs } = again.json<{ retryAfterMs: number }>()
      expect(retryAfterMs).toBeGreaterThan(29 * 60_000)
      expect(retryAfterMs).toBeLessThanOrEqual(30 * 60_000)
      expect(await pingEvents(task)).toHaveLength(1)

      await testDb.db.update(taskEvents).set({ at: new Date(Date.now() - 31 * 60_000) }).where(eq(taskEvents.taskId, task.id))
      expect((await ping('alpha', task)).statusCode).toBe(204)
      expect(await pingEvents(task)).toHaveLength(2)
    })

    it('notifies only the responsible, at once, even if every push kind is set to the digest', async () => {
      await testDb.db
        .insert(notificationPrefs)
        .values(NOTIFICATION_KINDS.map((event) => ({ userId: ids.beta, event, channel: 'push' as const, mode: 'digest' as const })))
        .onConflictDoNothing()
      const task = await create()
      webpush.sendNotification.mockClear()
      expect((await ping('alpha', task)).statusCode).toBe(204)

      const rows = await testDb.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.taskId, task.id), eq(notifications.event, 'ping')))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ userId: ids.beta })
      expect(rows[0]!.payload).toMatchObject({ title: 'Напоминание · alpha Тестов', body: '«Закупка»' })

      // Delivery runs after the commit; give it time when every suite runs at once.
      await vi.waitFor(() => expect(pushesTo('beta')).toHaveLength(1), { timeout: 5000 })
      expect(pushesTo('beta')[0]).toMatchObject({ title: 'Напоминание · alpha Тестов', url: `/?task=${task.id}` })
      for (const who of ['alpha', 'owner', 'admin', 'gamma', 'delta'] as const) expect(pushesTo(who), who).toHaveLength(0)

      const [event] = await pingEvents(task)
      expect(event).toMatchObject({ actorId: ids.alpha })
      const details = (await call('alpha', 'GET', `/api/tasks/${task.id}`)).json<{ events: { type: string }[] }>()
      expect(details.events.map((e) => e.type)).toContain('task_pinged')
    })
  })

  describe('search in task chats', () => {
    const say = async (who: Who, task: Task, body: string) => {
      const response = await call(who, 'POST', `/api/chats/${task.id}/messages`, { body })
      expect(response.statusCode, response.body).toBe(201)
      return response.json<{ id: string }>()
    }
    const search = async (who: Who, q: string) => {
      const response = await call(who, 'GET', `/api/tasks/search?q=${encodeURIComponent(q)}`)
      expect(response.statusCode, response.body).toBe(200)
      return response.json<TaskSearchResponse>().taskIds
    }

    it('finds by a word from the chat, in any case, and needs every word', async () => {
      const task = await create()
      await say('beta', task, 'Договор подписан поставщиком')
      await say('alpha', task, 'Ждём счёт_на оплату')
      expect(await search('alpha', 'ДОГОВОР')).toContain(task.id)
      expect(await search('alpha', 'договор счёт_на')).toContain(task.id)
      expect(await search('alpha', 'договор накладная')).not.toContain(task.id)
    })

    it('does not tell е from ё', async () => {
      const withYo = await create()
      const withYe = await create()
      await say('alpha', withYo, 'Сверка: Отчёт готов')
      await say('alpha', withYe, 'Сверка: отчет готов')
      for (const query of ['отчет', 'ОТЧЕТ', 'отчёт']) {
        expect(await search('alpha', query), query).toEqual(expect.arrayContaining([withYo.id, withYe.id]))
      }
    })

    it('treats % and _ literally', async () => {
      const task = await create()
      await say('alpha', task, 'скидка 15% на 2шт')
      expect(await search('alpha', '15%')).toContain(task.id)
      expect(await search('alpha', '1_%')).not.toContain(task.id)
    })

    it('ignores deleted messages', async () => {
      const task = await create()
      const message = await say('alpha', task, 'уникальноеслово')
      expect(await search('alpha', 'уникальноеслово')).toContain(task.id)
      expect((await call('alpha', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(204)
      expect(await search('alpha', 'уникальноеслово')).not.toContain(task.id)
    })

    it('never returns tasks the asker cannot see', async () => {
      const task = await create()
      await say('alpha', task, 'секретнаяфраза')
      expect(await search('delta', 'секретнаяфраза')).toEqual([])
      expect(await search('beta', 'секретнаяфраза')).toEqual([task.id])
      expect(await search('owner', 'секретнаяфраза')).toEqual([task.id])
    })

    it('rejects a query that is too short', async () => {
      expect((await call('alpha', 'GET', '/api/tasks/search?q=a')).statusCode).toBe(400)
    })

    it('finds a task whose words sit in different messages, in any order, whatever the case and ё or е', async () => {
      const task = await create()
      await say('beta', task, 'Альпака приехала')
      await say('alpha', task, 'Ждём ПЕРЕЛЁТ завтра')
      expect(await search('alpha', 'перелёт альпака')).toEqual([task.id])
      expect(await search('alpha', 'ПЕРЕЛЕТ')).toEqual([task.id])
      expect(await search('alpha', 'альпака перелет приехала завтра')).toEqual([task.id])
      expect(await search('alpha', 'альпака перелет верблюд')).toEqual([])
    })

    it('needs every word in one task: words spread over two tasks find neither', async () => {
      const first = await create()
      const second = await create()
      await say('alpha', first, 'жираф подписан')
      await say('alpha', second, 'бегемот выставлен')
      expect(await search('alpha', 'жираф бегемот')).toEqual([])
      expect(await search('alpha', 'жираф')).toEqual([first.id])
      expect(await search('alpha', 'бегемот')).toEqual([second.id])
    })

    it('takes %, _ and \\ in the query for the characters they are, not for patterns', async () => {
      const plain = await create()
      const marked = await create()
      await say('alpha', plain, 'ксерокс скидка')
      await say('alpha', marked, 'ксерокс ск_дка 10% c:\\temp')
      expect(await search('alpha', 'ксерокс ск_дка')).toEqual([marked.id])
      expect(await search('alpha', 'ксерокс ск%ка')).toEqual([])
      expect(await search('alpha', 'ксерокс 10%')).toEqual([marked.id])
      expect(await search('alpha', 'ксерокс c:\\temp')).toEqual([marked.id])
      expect(await search('alpha', 'ксерокс c:\\tmp')).toEqual([])
    })

    it('does not take a deleted message for the place of a word', async () => {
      const task = await create()
      await say('alpha', task, 'фламинго прилетели')
      const gone = await say('alpha', task, 'пеликан улетел')
      expect(await search('alpha', 'фламинго пеликан')).toEqual([task.id])
      expect((await call('alpha', 'DELETE', `/api/messages/${gone.id}`)).statusCode).toBe(204)
      expect(await search('alpha', 'фламинго пеликан')).toEqual([])
      expect(await search('alpha', 'фламинго')).toEqual([task.id])
    })

    it('hides what the asker cannot see among several words too', async () => {
      const task = await create()
      await say('alpha', task, 'тапир прибыл')
      await say('beta', task, 'капибара тоже')
      expect(await search('delta', 'тапир капибара')).toEqual([])
      expect(await search('gamma', 'тапир капибара')).toEqual([task.id])
    })

    it('finds by words of one or two letters, and by pieces of words, as without the index', async () => {
      const task = await create()
      await say('alpha', task, 'носорог на складе')
      expect(await search('alpha', 'на носорог')).toEqual([task.id])
      expect(await search('alpha', 'на склад носорог')).toEqual([task.id])
      expect(await search('alpha', 'носо рог')).toEqual([task.id])
      expect(await search('alpha', 'ос')).toContain(task.id)
      expect(await search('alpha', 'на носорог слон')).toEqual([])
    })

    it('asks a word of one or two letters of the whole chat, not only of the messages that have the other words', async () => {
      const task = await create()
      await say('alpha', task, 'бизон прибыл')
      const elsewhere = await say('alpha', task, 'на складе')
      expect(await search('alpha', 'бизон на')).toEqual([task.id])
      expect(await search('alpha', 'на бизон')).toEqual([task.id])
      expect(await search('alpha', 'на склад бизон')).toEqual([task.id])
      expect(await search('alpha', 'на бизон слон')).toEqual([])
      expect((await call('alpha', 'DELETE', `/api/messages/${elsewhere.id}`)).statusCode).toBe(204)
      expect(await search('alpha', 'бизон на')).toEqual([])
      expect(await search('alpha', 'бизон')).toEqual([task.id])
    })

    it('does not mix up the chats of two tasks when a word of one or two letters is asked', async () => {
      const first = await create()
      const second = await create()
      await say('alpha', first, 'лемур прибыл')
      await say('alpha', second, 'на складе')
      expect(await search('alpha', 'лемур на')).toEqual([])
      await say('alpha', first, 'и на борту')
      expect(await search('alpha', 'лемур на')).toEqual([first.id])
    })
  })

  describe('the index of the search in task chats (migration 0014)', () => {
    it('is there, on the text in the form of the query and on the live messages of tasks', async () => {
      const { rows } = await testDb.pool.query<{ indexdef: string }>(
        `select indexdef from pg_indexes where tablename = 'messages' and indexname = 'messages_task_search_idx'`,
      )
      expect(rows).toHaveLength(1)
      const { indexdef } = rows[0]!
      expect(indexdef).toContain('USING gin')
      expect(indexdef).toContain(`(replace(lower(body), 'ё'::text, 'е'::text) gin_trgm_ops)`)
      expect(indexdef).toContain('WHERE ((task_id IS NOT NULL) AND (deleted_at IS NULL))')
    })

    it('has trigrams of Cyrillic words on this database (a database in the C locale would have none)', async () => {
      const { rows } = await testDb.pool.query<{ trigrams: number; folded: string }>(
        `select cardinality(show_trgm('отчёт')) as trigrams, replace(lower('ОТЧЁТ'), 'ё', 'е') as folded`,
      )
      expect(rows[0]).toEqual({ trigrams: 6, folded: 'отчет' })
    })

    // The words of the query and how many of them the index looks up. A word of one or two letters has no trigrams: the index is not asked
    // for it, the chat of each task left is (a scan of the whole index for it would cost more than reading the table).
    it.each([
      [['договор'], 1],
      [['договор', 'счет'], 2],
      [['договор', 'счет', 'оплата'], 3],
      [['счет', 'на'], 1],
      [['на', 'счет', 'оплата'], 2],
    ] as const)('is what the planner takes for the query of the search for %j, in %i scan(s)', async (words, scans) => {
      const { sql: text, params } = taskIdsWithWords(testDb.db, [...words]).toSQL()
      const client = await testDb.pool.connect()
      try {
        await client.query('begin')
        // On a few rows the planner reads the table. With that off, and the other index that can answer the condition (tasks, by id) out of
        // the way for this transaction, it takes the search index if the query spells the text and the conditions as the index does, and
        // reads the table all the same if it does not.
        await client.query('set local enable_seqscan = off')
        await client.query('drop index messages_task_created_idx')
        const plan = (await client.query<{ 'QUERY PLAN': string }>(`explain ${text}`, params as unknown[])).rows.map((row) => row['QUERY PLAN']).join('\n')
        // The scans of the main query that look a word up (with an Index Cond on the text; a scan of the whole index has none). What a subplan
        // reads (the chat of a task, for a word of two letters) comes after the main query.
        const [main] = plan.split(/^ *SubPlan \d+$/m)
        const lookups = main!.match(/Bitmap Index Scan on messages_task_search_idx[^\n]*\n\s*Index Cond: \(replace\(lower\(body\)/g) ?? []
        expect(lookups, plan).toHaveLength(scans)
      } finally {
        await client.query('rollback')
        client.release()
      }
    })
  })
})
