import type { NotificationPrefDto, Task, TaskDetailsDto, TelegramLinkDto, TelegramStatusDto } from '@task-manager/shared/model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { notifications, pushSubscriptions, telegramLinkCodes, telegramLinks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { Notifier } from '../notifications/dispatcher'
import { insertNotifications } from '../notifications/service'
import { Scheduler } from '../notifications/scheduler'
import { createBotApi } from './client'
import { failWith, fakeBotApi } from './fake-bot'
import { createLinkCode } from './link'
import { TelegramPoller } from './poller'
import { TelegramSender } from './sender'

const webpush = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }))
vi.mock('web-push', () => ({ default: webpush, ...webpush }))

const TOKEN = '123456:SECRET-token_abc'
const PUBLIC_URL = 'https://tasks.example.com'
const DAY_MS = 86_400_000

/** Everything the server logged about Telegram in these tests; the last test checks it for secrets. */
const logged: string[] = []
const capture = {
  warn: (...args: unknown[]) => void logged.push(JSON.stringify(args)),
  error: (...args: unknown[]) => void logged.push(JSON.stringify(args)),
  info: (...args: unknown[]) => void logged.push(JSON.stringify(args)),
}

describe.skipIf(!TEST_DATABASE_URL)('telegram', { timeout: 30_000 }, () => {
  const bot = fakeBotApi()
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let baseUrl: string
  let config: ReturnType<typeof loadConfig>
  let notifier: Notifier
  let scheduler: Scheduler
  let poller: TelegramPoller
  const ids = () => company.ids
  const call = (who: Person, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => company.call(who, method, url, payload)

  beforeAll(async () => {
    baseUrl = await bot.listen()
    config = loadConfig({
      NODE_ENV: 'test',
      PUBLIC_URL,
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_BOT_USERNAME: 'tm_test_bot',
      TELEGRAM_API_URL: baseUrl,
      VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
      VAPID_PRIVATE_KEY: 'private-key-for-tests',
    })
    testDb = await createTestDb()
    app = buildApp(config, { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    notifier = new Notifier(testDb.db, config, capture)
    scheduler = new Scheduler(testDb.db, config, notifier, { log: capture })
    poller = new TelegramPoller(testDb.db, createBotApi({ token: TOKEN, baseUrl }), capture)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
    await bot.close()
  }, 60_000)

  beforeEach(async () => {
    bot.reset()
    webpush.sendNotification.mockReset()
    webpush.sendNotification.mockResolvedValue({ statusCode: 201 })
    await testDb.db.delete(telegramLinks)
    await testDb.db.delete(telegramLinkCodes)
    // Whatever earlier tests left owed must not leak into this one.
    await testDb.db.update(notifications).set({ telegramDeliveredAt: new Date() })
  })

  const link = (who: Person, chatId: number) => testDb.db.insert(telegramLinks).values({ userId: ids()[who], chatId })
  const setPref = (who: Person, kind: string, telegram: string) => call(who, 'PUT', '/api/notifications/prefs', { kind, telegram })
  const linkedChat = async (who: Person) => (await testDb.db.select().from(telegramLinks).where(eq(telegramLinks.userId, ids()[who])))[0]?.chatId ?? null

  async function create(who: Person, body: Record<string, unknown>): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2099-01-14', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  const rowsOf = (who: Person, taskId: string) =>
    testDb.db.select().from(notifications).where(and(eq(notifications.userId, ids()[who]), eq(notifications.taskId, taskId)))

  /** A notification the Telegram sender owes, written directly (the push side is already settled). */
  async function owe(who: Person, row: { taskId?: string; mode?: 'instant' | 'digest'; ageHours?: number; title?: string; event?: string } = {}) {
    await testDb.db.insert(notifications).values({
      userId: ids()[who],
      event: 'assigned',
      taskId: row.taskId ?? null,
      payload: { title: row.title ?? 'Новая задача · Иван', body: 'СЕКРЕТНЫЙ-КОММЕНТАРИЙ', url: '/?chat=general', event: row.event ?? 'task_created' },
      pushMode: 'off',
      deliveredAt: new Date(),
      telegramMode: row.mode ?? 'instant',
      telegramDeliveredAt: null,
      createdAt: new Date(Date.now() - (row.ageHours ?? 0) * 3_600_000),
    })
  }
  const stillOwed = async () => (await testDb.db.select().from(notifications)).filter((row) => row.telegramDeliveredAt === null)
  const sender = (timeoutMs?: number) =>
    new TelegramSender(testDb.db, config, capture, createBotApi({ token: TOKEN, baseUrl, timeoutMs, sleep: async () => {} }))

  describe('linking a chat', () => {
    it('gives a code that lives ten minutes and is stored only as a hash', async () => {
      const response = await call('e1', 'POST', '/api/telegram/link')
      expect(response.statusCode).toBe(200)
      const { url, expiresAt } = response.json<TelegramLinkDto>()
      const code = new URL(url).searchParams.get('start')!
      expect(url.startsWith('https://t.me/tm_test_bot?start=')).toBe(true)
      expect(code.length).toBeGreaterThanOrEqual(43)
      expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000)
      expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60_000)
      const stored = await testDb.db.select().from(telegramLinkCodes)
      expect(stored).toHaveLength(1)
      expect(stored[0]!.codeHash).toBe(hashToken(code))
      expect(stored[0]!.codeHash).not.toBe(code)
      // A second press replaces the first code.
      await call('e1', 'POST', '/api/telegram/link')
      expect(await testDb.db.select().from(telegramLinkCodes)).toHaveLength(1)
      // Two different codes never coincide.
      const another = (await call('e2', 'POST', '/api/telegram/link')).json<TelegramLinkDto>()
      expect(new URL(another.url).searchParams.get('start')).not.toBe(code)
    })

    it('links the chat that sends a live code, once, and answers «Готово»', async () => {
      const { url } = (await call('e1', 'POST', '/api/telegram/link')).json<TelegramLinkDto>()
      const code = new URL(url).searchParams.get('start')!
      bot.state.updates.push({ update_id: 10, message: { text: `/start ${code}`, chat: { id: 111, type: 'private' } } })
      await poller.poll()
      expect(await linkedChat('e1')).toBe(111)
      expect(bot.sent()).toEqual([{ chatId: 111, text: expect.stringContaining('Готово, подключено к E1 Тестов') }])
      expect((await call('e1', 'GET', '/api/telegram')).json<TelegramStatusDto>()).toMatchObject({ linked: true })

      // The same code from another chat: spent.
      bot.reset()
      bot.state.updates.push({ update_id: 11, message: { text: `/start ${code}`, chat: { id: 222, type: 'private' } } })
      await poller.poll()
      expect(await linkedChat('e1')).toBe(111)
      expect(bot.sent()[0]!.text).toContain('Код не подошёл')
    })

    it('refuses an expired code, a made-up one and anything that is not /start <code>', async () => {
      await testDb.db.insert(telegramLinkCodes).values({ codeHash: hashToken('old-code-old-code-old-code'), userId: ids().e1, expiresAt: new Date(Date.now() - 1000) })
      bot.state.updates.push(
        { update_id: 20, message: { text: '/start old-code-old-code-old-code', chat: { id: 333, type: 'private' } } },
        { update_id: 21, message: { text: '/start made-up-made-up-made-up-1234', chat: { id: 334, type: 'private' } } },
        { update_id: 22, message: { text: 'Привет, привяжи меня к e1', chat: { id: 335, type: 'private' } } },
        { update_id: 23, message: { text: '/start', chat: { id: 336, type: 'private' } } },
        { update_id: 24, message: { text: '/start ../../etc;drop table', chat: { id: 337, type: 'private' } } },
      )
      await poller.poll()
      expect(await testDb.db.select().from(telegramLinks)).toHaveLength(0)
      const texts = bot.sent().map((m) => m.text)
      expect(texts[0]).toContain('Код не подошёл')
      expect(texts[1]).toContain('Код не подошёл')
      for (const hint of texts.slice(2)) expect(hint).toContain('карточку сотрудника')
    })

    it('ignores a code sent in a group and updates that are not messages', async () => {
      const { url } = (await call('e1', 'POST', '/api/telegram/link')).json<TelegramLinkDto>()
      const code = new URL(url).searchParams.get('start')!
      bot.state.updates.push({ update_id: 30, message: { text: `/start ${code}`, chat: { id: -500, type: 'group' } } }, { update_id: 31, edited_message: {} })
      await poller.poll()
      expect(await testDb.db.select().from(telegramLinks)).toHaveLength(0)
      expect(bot.sent()).toHaveLength(0)
      expect(await testDb.db.select().from(telegramLinkCodes)).toHaveLength(1)
    })

    it('moves a chat that belonged to someone else to the owner of the new code', async () => {
      await link('e1', 444)
      const { code } = await createLinkCode(testDb.db, ids().e2)
      bot.state.updates.push({ update_id: 40, message: { text: `/start ${code}`, chat: { id: 444, type: 'private' } } })
      await poller.poll()
      expect(await linkedChat('e1')).toBeNull()
      expect(await linkedChat('e2')).toBe(444)
    })

    it('answers a stranger chat once in a few minutes, not on every message', async () => {
      bot.state.updates.push(
        { update_id: 70, message: { text: 'раз', chat: { id: 880, type: 'private' } } },
        { update_id: 71, message: { text: 'два', chat: { id: 880, type: 'private' } } },
        { update_id: 72, message: { text: '/start made-up-made-up-made-up-1234', chat: { id: 880, type: 'private' } } },
        { update_id: 73, message: { text: 'три', chat: { id: 881, type: 'private' } } },
      )
      await poller.poll()
      expect(bot.sent().map((m) => m.chatId)).toEqual([880, 881])
      expect(bot.calls.find((c) => c.path.endsWith('/getUpdates'))!.body.limit).toBe(100)
    })

    it('treats a wrong answer of Telegram as an error and does not move the offset', async () => {
      const own = new TelegramPoller(testDb.db, createBotApi({ token: TOKEN, baseUrl }), capture)
      bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result: [{ update_id: 'x', message: 5 }] }))
      await expect(own.poll()).rejects.toMatchObject({ code: 502 })
      bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result: { not: 'a list' } }))
      await expect(own.poll()).rejects.toMatchObject({ code: 502 })
      bot.reset()
      bot.state.updates.push({ update_id: 5, message: { text: 'привет', chat: { id: 890, type: 'private' } } })
      await own.poll()
      // The offset is still 0 after the failures: the update was fetched from the start.
      expect(bot.calls.find((c) => c.path.endsWith('/getUpdates'))!.body.offset).toBe(0)
    })

    it('does not link a disabled person', async () => {
      // A code of a blocked person can no longer be made (next test); one that was written some other way is still no way in.
      const code = 'blocked-code-blocked-code-1234'
      await testDb.db.insert(telegramLinkCodes).values({ codeHash: hashToken(code), userId: ids().x, expiresAt: new Date(Date.now() + 60_000) })
      bot.state.updates.push({ update_id: 100, message: { text: `/start ${code}`, chat: { id: 555, type: 'private' } } })
      await poller.poll()
      expect(await testDb.db.select().from(telegramLinks)).toHaveLength(0)
    })

    it('gives a disabled person no code to link with (401), as their session would say', async () => {
      await expect(createLinkCode(testDb.db, ids().x)).rejects.toMatchObject({ status: 401 })
      expect(await testDb.db.select().from(telegramLinkCodes)).toHaveLength(0)
    })

    it('moves the offset past what it handled', async () => {
      bot.state.updates.push({ update_id: 110, message: { text: 'привет', chat: { id: 1, type: 'private' } } })
      await poller.poll()
      await poller.poll()
      const polls = bot.calls.filter((c) => c.path.endsWith('/getUpdates')).map((c) => c.body.offset)
      expect(polls.slice(-2)).toEqual([expect.any(Number), 111])
    })

    it('unlinks on request and sends the test message', async () => {
      expect((await call('e1', 'POST', '/api/telegram/test')).statusCode).toBe(409)
      await link('e1', 666)
      expect((await call('e1', 'POST', '/api/telegram/test')).statusCode).toBe(204)
      expect(bot.sent()).toEqual([{ chatId: 666, text: expect.stringContaining('Тестовое сообщение') }])
      expect((await call('e1', 'DELETE', '/api/telegram')).statusCode).toBe(204)
      expect((await call('e1', 'GET', '/api/telegram')).json<TelegramStatusDto>()).toEqual({ linked: false, linkedAt: null, bot: null })
    })

    it('drops the link by itself when Telegram answers 403 to the test message', async () => {
      await link('e1', 666)
      bot.state.respond = failWith(403)
      const response = await call('e1', 'POST', '/api/telegram/test')
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ error: 'conflict', message: 'Бот заблокирован в этом чате, подключение снято. Подключите Telegram заново.' })
      expect(await linkedChat('e1')).toBeNull()
    })

    it('says in Russian that Telegram did not answer the test message, with a code the web shows as is', async () => {
      await link('e1', 666)
      bot.state.respond = (_call, res) => void res.socket?.destroy()
      const response = await call('e1', 'POST', '/api/telegram/test')
      expect(response.statusCode).toBe(502)
      expect(response.json()).toEqual({ error: 'unavailable', message: 'Telegram сейчас не отвечает — тестовое не отправлено. Попробуйте позже.' })
      expect(await linkedChat('e1')).toBe(666)
    })

    it('tells the card when the bot has been cut off from Telegram for a minute, and when it is back', async () => {
      let clock = Date.parse('2026-10-30T08:36:00Z')
      const own = new TelegramPoller(testDb.db, createBotApi({ token: TOKEN, baseUrl }), capture, () => new Date(clock))
      expect(own.status()).toEqual({ online: true, since: null })
      bot.state.respond = failWith(502)
      await expect(own.poll()).rejects.toMatchObject({ code: 502 })
      clock += 59_000
      await expect(own.poll()).rejects.toMatchObject({ code: 502 })
      // A short break does not blink.
      expect(own.status()).toEqual({ online: true, since: null })
      clock += 1_000
      expect(own.status()).toEqual({ online: false, since: '2026-10-30T08:36:00.000Z' })
      bot.state.respond = null
      await own.poll()
      expect(own.status()).toEqual({ online: true, since: null })
    })

    it('gives the bot status in GET /telegram only where this process polls', async () => {
      expect((await call('e1', 'GET', '/api/telegram')).json<TelegramStatusDto>().bot).toBeNull()
      const silent = fakeBotApi()
      silent.state.respond = failWith(502)
      const polling = buildApp(
        loadConfig({ NODE_ENV: 'test', PUBLIC_URL, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_BOT_USERNAME: 'tm_test_bot', TELEGRAM_API_URL: await silent.listen(), TELEGRAM_POLLING: '1' }),
        { db: testDb.db },
      )
      await polling.ready()
      try {
        await vi.waitFor(() => expect(silent.calls.length).toBeGreaterThan(0))
        const response = await polling.inject({ method: 'GET', url: '/api/telegram', cookies: { tm_session: company.tokens.e1! } })
        // One failed poll is not «without connection» yet.
        expect(response.json<TelegramStatusDto>().bot).toEqual({ online: true, since: null })
      } finally {
        await polling.close()
        await silent.close()
      }
    })
  })

  describe('without the bot', () => {
    it('refuses plain http to a foreign host', () => {
      const foreign = loadConfig({ NODE_ENV: 'development', TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_BOT_USERNAME: 'b', TELEGRAM_API_URL: 'http://proxy.example.com' })
      const lines: unknown[] = []
      expect(new TelegramSender(testDb.db, foreign, { warn: () => {}, error: (...a: unknown[]) => void lines.push(a) }).client).toBeNull()
      expect(lines).toHaveLength(1)
      const local = loadConfig({ NODE_ENV: 'development', TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_BOT_USERNAME: 'b', TELEGRAM_API_URL: 'http://127.0.0.1:8081' })
      expect(new TelegramSender(testDb.db, local).client).not.toBeNull()
    })

    it('has no routes, no sender and no polling', async () => {
      const off = buildApp(loadConfig({ NODE_ENV: 'test', TELEGRAM_BOT_USERNAME: 'tm_test_bot', TELEGRAM_POLLING: '1' }), { db: testDb.db })
      await off.ready()
      for (const [method, url] of [['GET', '/api/telegram'], ['POST', '/api/telegram/link'], ['POST', '/api/telegram/test']] as const) {
        const response = await off.inject({ method, url, cookies: { tm_session: company.tokens.e1! } })
        expect(response.statusCode, url).toBe(404)
      }
      const quiet = new TelegramSender(testDb.db, loadConfig({ NODE_ENV: 'test' }))
      expect(quiet.client).toBeNull()
      await off.close()
      expect(bot.calls).toHaveLength(0)
    })
  })

  describe('delivery', () => {
    it('sends a «Сразу» notice with the title, who and what, the deadline and a link — nothing else', async () => {
      await link('e1', 701)
      expect((await setPref('e1', 'assigned', 'instant')).statusCode).toBe(200)
      const task = await create('m1', {
        title: 'Отчёт <b>"Q3"</b> & co',
        description: 'СЕКРЕТНОЕ-ОПИСАНИЕ',
        responsibleId: ids().e1,
        dueDate: '2099-01-14',
        dueTime: '15:00',
      })
      await vi.waitFor(() => expect(bot.sent()).toHaveLength(1))
      const [message] = bot.sent()
      expect(message!.chatId).toBe(701)
      expect(message!.text).toContain('<b>Новая задача · M1 Тестов</b>')
      expect(message!.text).toContain('«Отчёт &lt;b&gt;&quot;Q3&quot;&lt;/b&gt; &amp; co»')
      // A date outside the current year carries its year (the deadline is in 2099).
      expect(message!.text).toContain('срок 14 янв 2099, 15:00')
      expect(message!.text).toContain(`${PUBLIC_URL}/?task=${task.id}`)
      expect(message!.text).not.toContain('СЕКРЕТНОЕ')
      expect(bot.calls[0]!.body).toMatchObject({ parse_mode: 'HTML' })
      expect(bot.calls[0]!.path).toBe(`/bot${TOKEN}/sendMessage`)
      await vi.waitFor(async () => expect((await rowsOf('e1', task.id))[0]!.telegramDeliveredAt).not.toBeNull())
    })

    it('sends nothing to a person who linked no chat, and nothing by default', async () => {
      await setPref('e2', 'assigned', 'instant')
      const task = await create('m1', { responsibleId: ids().e2 })
      await link('e3', 702)
      const other = await create('m2', { responsibleId: ids().e3 })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(bot.sent()).toHaveLength(0)
      expect(await rowsOf('e2', task.id)).toMatchObject([{ telegramMode: 'off' }])
      expect(await rowsOf('e3', other.id)).toMatchObject([{ telegramMode: 'off' }])
      expect((await stillOwed()).length).toBe(0)
    })

    it('keeps «Сводкой в 18:00» for the evening and then sends a list of tasks with links, once', async () => {
      await link('e1', 703)
      await setPref('e1', 'assigned', 'digest')
      const task = await create('m1', { title: 'Сводная задача', responsibleId: ids().e1 })
      expect(await rowsOf('e1', task.id)).toMatchObject([{ telegramMode: 'digest', telegramDeliveredAt: null }])
      await scheduler.tick(new Date(Date.now() + 1000))
      expect(bot.sent()).toHaveLength(0)

      const tomorrow = new Date(Date.now() + DAY_MS + 3 * 3_600_000).toISOString().slice(0, 10)
      await scheduler.tick(new Date(`${tomorrow}T18:05:00+03:00`))
      expect(bot.sent()).toHaveLength(1)
      const text = bot.sent()[0]!.text
      expect(text).toContain('Сводка за день')
      expect(text).toContain('«Сводная задача»')
      expect(text).toContain(`${PUBLIC_URL}/?task=${task.id}`)
      await scheduler.tick(new Date(`${tomorrow}T18:06:00+03:00`))
      expect(bot.sent()).toHaveLength(1)
      expect(await rowsOf('e1', task.id)).toMatchObject([{ telegramDeliveredAt: expect.any(Date) }])
    })

    it('splits a summary longer than 4096 characters into messages', async () => {
      await link('e1', 704)
      for (let i = 0; i < 60; i += 1) await owe('e1', { mode: 'digest', title: `Задача ${i} ${'ы'.repeat(150)}`, event: 'task_completed' })
      const tomorrow = new Date(Date.now() + DAY_MS + 3 * 3_600_000).toISOString().slice(0, 10)
      await scheduler.tick(new Date(`${tomorrow}T18:05:00+03:00`))
      expect(bot.sent().length).toBeGreaterThan(1)
      for (const message of bot.sent()) expect(message.text.length).toBeLessThanOrEqual(4096)
      expect(bot.sent().map((m) => m.text).join('\n')).toContain('Завершено (60)')
    })

    it('does not send what is older than 24 hours, only marks it', async () => {
      await link('e1', 705)
      await owe('e1', { ageHours: 25 })
      await owe('e1', { ageHours: 1 })
      await notifier.telegram.kick()
      expect(bot.sent()).toHaveLength(1)
      expect(await stillOwed()).toHaveLength(0)
    })

    it('drops the link on 403 and does not try that notice again', async () => {
      await link('e1', 706)
      await owe('e1')
      bot.state.respond = failWith(403)
      await notifier.telegram.kick()
      expect(await linkedChat('e1')).toBeNull()
      expect(await stillOwed()).toHaveLength(0)
      expect(bot.sent()).toHaveLength(1)
    })

    it('waits out a 429 and sends the notice once', async () => {
      await link('e1', 707)
      await owe('e1')
      let first = true
      bot.state.respond = (_call, res) => {
        if (first) {
          first = false
          res.statusCode = 429
          return res.end(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }))
        }
        res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }))
      }
      await sender().kick()
      expect(bot.sent()).toHaveLength(2)
      expect(await stillOwed()).toHaveLength(0)
    })

    it('keeps the notice for the next try when Telegram is silent, and pushes do not wait', async () => {
      await link('e1', 708)
      await testDb.db.insert(pushSubscriptions).values({ userId: ids().e1, endpoint: 'https://fcm.googleapis.com/fcm/send/e1-t', p256dh: 'p', auth: 'a' })
      await testDb.db.insert(notifications).values({
        userId: ids().e1,
        event: 'assigned',
        payload: { title: 'Новая задача · Иван', body: 'x', url: '/', event: 'task_created' },
        pushMode: 'instant',
        telegramMode: 'instant',
        telegramDeliveredAt: null,
      })
      bot.state.respond = () => {} // never answers
      const slow = new Notifier(testDb.db, config, capture, sender(150))
      await Promise.all([slow.kick(), slow.telegram.kick()])
      expect(webpush.sendNotification).toHaveBeenCalledTimes(1)
      expect(await stillOwed()).toHaveLength(1)

      bot.state.respond = null
      await sender().kick()
      expect(await stillOwed()).toHaveLength(0)
      expect(bot.sent().filter((m) => m.chatId === 708)).toHaveLength(2)
    })

    it('keeps the notice after a 500 too, and gives up on a 400 that can never work', async () => {
      await link('e1', 709)
      await owe('e1')
      bot.state.respond = failWith(500)
      await sender().kick()
      expect(await stillOwed()).toHaveLength(1)
      // The log names the cause in our words.
      expect(logged.some((line) => line.includes('telegram send failed') && line.includes('"reason":"Telegram answered 500"'))).toBe(true)
      bot.state.respond = failWith(400)
      await sender().kick()
      expect(await stillOwed()).toHaveLength(0)
      expect(await linkedChat('e1')).toBe(709)
    })

    it('does not hold the notice locked while Telegram is silent: reading, folding and the push go on', async () => {
      await link('e1', 720)
      await setPref('e1', 'assigned', 'instant')
      await testDb.db.insert(pushSubscriptions).values({ userId: ids().e1, endpoint: 'https://fcm.googleapis.com/fcm/send/e1-lock', p256dh: 'p', auth: 'a' }).onConflictDoNothing()
      bot.state.respond = () => {} // Telegram never answers
      const task = await create('m1', { responsibleId: ids().e1 })
      await vi.waitFor(() => expect(bot.sent()).toHaveLength(1))
      // The push of the very same row is not held back.
      await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalled(), { timeout: 3000 })

      const [row] = await rowsOf('e1', task.id)
      const started = Date.now()
      expect((await call('e1', 'POST', '/api/notifications/read', { ids: [row!.id] })).statusCode).toBe(204)
      // Another change to the same task folds into that row (an UPDATE of it) at once.
      await testDb.db.transaction((tx) =>
        insertNotifications(tx, [
          { userId: ids().e1, kind: 'assigned', taskId: task.id, title: 'Новое', body: 'Новое', dedupeKey: 'fold:' + task.id, meta: { event: 'task_updated' } },
        ]),
      )
      expect(Date.now() - started).toBeLessThan(2000)
    })

    it('gives a claim that was never settled back after its lease runs out, and leaves a live one alone', async () => {
      await link('e1', 721)
      await owe('e1', { title: 'Живая' })
      await owe('e1', { title: 'Брошенная' })
      const rows = await testDb.db.select().from(notifications).where(eq(notifications.userId, ids().e1))
      const mine = rows.filter((r) => r.telegramDeliveredAt === null)
      expect(mine).toHaveLength(2)
      await testDb.db.update(notifications).set({ telegramDeliveredAt: sql`now() + interval '100 years' + interval '4 minutes'` }).where(eq(notifications.id, mine[0]!.id))
      await testDb.db.update(notifications).set({ telegramDeliveredAt: sql`now() + interval '100 years' - interval '1 minute'` }).where(eq(notifications.id, mine[1]!.id))
      await sender().kick()
      expect(bot.sent()).toHaveLength(1)
      const after = await testDb.db.select().from(notifications).where(inArray(notifications.id, mine.map((r) => r.id)))
      expect(after.find((r) => r.id === mine[1]!.id)!.telegramDeliveredAt!.getTime()).toBeLessThan(Date.now() + 1000)
      expect(after.find((r) => r.id === mine[0]!.id)!.telegramDeliveredAt!.getTime()).toBeGreaterThan(Date.now() + 50 * 365 * DAY_MS)
    })

    it('sends nothing to a disabled person even if a chat is still linked', async () => {
      await link('x', 722)
      await owe('x')
      await sender().kick()
      expect(bot.sent()).toHaveLength(0)
      expect(await stillOwed()).toHaveLength(0)
    })

    it('does not count an answer without a message id as sent', async () => {
      await link('e1', 723)
      await owe('e1')
      bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result: true }))
      await sender().kick()
      expect(await stillOwed()).toHaveLength(1)
    })

    it('two senders at once send a notice once', async () => {
      await link('e1', 710)
      await owe('e1')
      await Promise.all([sender().kick(), sender().kick(), sender().kick()])
      expect(bot.sent()).toHaveLength(1)
    })

    it('sends the owner only completed and overdue tasks of the directors', async () => {
      await link('o', 711)
      await setPref('o', 'owner_alert', 'instant')
      await setPref('o', 'owner_activity', 'instant')
      const task = await create('d1', { responsibleId: ids().m1, dueDate: '2026-12-14', dueTime: '15:00' })
      await call('m1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress' })
      await scheduler.tick(new Date('2026-12-14T12:30:00Z'))
      expect((await call('m1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'done' })).statusCode).toBe(200)
      const details = await call('d1', 'GET', `/api/tasks/${task.id}`)
      expect(details.statusCode, details.body).toBe(200)
      const submission = details.json<TaskDetailsDto>().currentSubmission
      expect(submission).toBeTruthy()
      const accepted = await call('d1', 'POST', `/api/tasks/${task.id}/review`, { action: 'accept', submissionEventId: submission!.eventId })
      expect(accepted.statusCode, accepted.body).toBe(200)
      expect(accepted.json<Task>()).toMatchObject({ status: 'done' })
      await notifier.telegram.kick()
      const rows = await rowsOf('o', task.id)
      const byEvent = Object.fromEntries(rows.map((row) => [String(row.payload.event), row.telegramMode]))
      expect(byEvent).toMatchObject({ task_created: 'off', task_overdue: 'instant', task_completed: 'instant' })
      const titles = bot.sent().filter((m) => m.chatId === 711).map((m) => m.text.split('\n')[0])
      expect(titles.some((t) => t!.includes('Просрочена задача'))).toBe(true)
      expect(titles.some((t) => t!.includes('Результат принят'))).toBe(true)
      expect(titles.some((t) => t!.includes('Новая задача'))).toBe(false)
    })
  })

  it('leaves the pushes as they were: a person without Telegram gets the push and no Telegram row owed', async () => {
    await testDb.db.insert(pushSubscriptions).values({ userId: ids().e3, endpoint: 'https://fcm.googleapis.com/fcm/send/e3-t', p256dh: 'p', auth: 'a' }).onConflictDoNothing()
    const task = await create('m2', { responsibleId: ids().e3 })
    await vi.waitFor(() => expect(webpush.sendNotification).toHaveBeenCalled())
    expect(await rowsOf('e3', task.id)).toMatchObject([{ telegramMode: 'off', telegramDeliveredAt: expect.any(Date) }])
  })

  it('shows the Telegram choice in the settings and keeps it apart from the push', async () => {
    await setPref('e1', 'closed', 'digest')
    const prefs = (await call('e1', 'GET', '/api/notifications/prefs')).json<NotificationPrefDto[]>()
    expect(prefs.find((p) => p.kind === 'closed')).toMatchObject({ push: 'instant', telegram: 'digest' })
    expect(prefs.find((p) => p.kind === 'assigned')!.telegram).toBe('instant')
    await setPref('e1', 'closed', 'off')
    await setPref('e1', 'assigned', 'off')
  })

  it('never writes the bot token or a task text to the log', () => {
    expect(logged.length).toBeGreaterThan(0)
    for (const line of logged) {
      expect(line).not.toContain('SECRET-token')
      expect(line).not.toContain('123456:')
      expect(line).not.toContain('СЕКРЕТН')
      expect(line).not.toContain('Отчёт')
    }
  })
})
