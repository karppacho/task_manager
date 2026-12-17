import { randomBytes } from 'node:crypto'
import type { MessagesPage, NotificationsPage, RatingDto, TopFivePayload, UnreadDto } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { messages, notifications, sessions, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { Notifier } from '../notifications/dispatcher'
import { Scheduler } from '../notifications/scheduler'

type Who = 'owner' | 'alpha' | 'beta' | 'delta' | 'gamma' | 'omega' | 'off'

const config = loadConfig({ NODE_ENV: 'test' })
const at = (date: string, time = '12:00') => new Date(`${date}T${time}:00+03:00`)

describe.skipIf(!TEST_DATABASE_URL)('rating API and the top five', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let scheduler: Scheduler
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>
  const lastNames: Record<Who, string> = {
    owner: 'Собственников',
    alpha: 'Яковлев',
    beta: 'Борисов',
    delta: 'Абрамов',
    gamma: 'Громов',
    omega: 'Омегин',
    off: 'Уволенов',
  }

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(config, { db: testDb.db })
    await app.ready()
    scheduler = new Scheduler(testDb.db, config, new Notifier(testDb.db, config))
    for (const who of Object.keys(lastNames) as Who[]) {
      const [user] = await testDb.db
        .insert(users)
        .values({
          login: who,
          firstName: who,
          lastName: lastNames[who],
          role: who === 'owner' ? 'owner' : 'member',
          isAdmin: who === 'owner',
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

  const call = (who: Who, method: 'GET' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] } })

  const doneTask = (who: Who, dueDate: string, completed: string) =>
    testDb.db.insert(tasks).values({
      title: 'Задача',
      authorId: ids.owner,
      responsibleId: ids[who],
      status: 'done',
      dueDate,
      completedAt: at(completed),
      startedAt: at(completed),
    })

  /** Both suites use the same week, starting on Monday. */
  async function seedWeek(monday: string) {
    const day = (n: number) => new Date(Date.parse(`${monday}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
    await doneTask('alpha', day(4), day(2)) // on time, a day early: 12
    await doneTask('delta', day(4), day(1)) // 12: ties with alpha on points and tasks on time
    await doneTask('beta', day(3), day(3)) // 10
    await doneTask('beta', day(3), day(3)) // 10 -> 20
    await doneTask('owner', day(0), day(2)) // The author completed their own task late: +2.
  }

  describe('GET /api/rating', () => {
    beforeAll(async () => {
      await seedWeek('2026-09-14')
      await doneTask('off', '2026-09-18', '2026-09-16') // disabled: not in the table
    })

    it('ranks the week by points, then done on time, then last name; the rest go to noTasks', async () => {
      const response = await call('gamma', 'GET', '/api/rating?period=week&at=2026-09-16')
      expect(response.statusCode, response.body).toBe(200)
      const rating = response.json<RatingDto>()
      expect(rating).toMatchObject({ period: 'week', from: '2026-09-14', to: '2026-09-18' })
      expect(rating.rows).toEqual([
        { userId: ids.beta, place: 1, points: 20, done: 2, doneOnTime: 2 },
        // 12 points each: tie goes to the last name (Абрамов before Яковлев).
        { userId: ids.delta, place: 2, points: 12, done: 1, doneOnTime: 1 },
        { userId: ids.alpha, place: 3, points: 12, done: 1, doneOnTime: 1 },
        { userId: ids.owner, place: 4, points: 2, done: 1, doneOnTime: 0 },
      ])
      expect([...rating.noTasks].sort()).toEqual([ids.gamma, ids.omega].sort())
    })

    it('the month covers the whole calendar month; a quiet week is all noTasks', async () => {
      await doneTask('omega', '2026-09-01', '2026-09-01')
      const month = (await call('gamma', 'GET', '/api/rating?period=month&at=2026-09-15')).json<RatingDto>()
      expect(month).toMatchObject({ period: 'month', from: '2026-09-01', to: '2026-09-30' })
      expect(month.rows.find((row) => row.userId === ids.omega)).toMatchObject({ points: 10 })
      const quiet = (await call('gamma', 'GET', '/api/rating?at=2026-08-12')).json<RatingDto>()
      expect(quiet.rows).toEqual([])
      expect(quiet.noTasks).toHaveLength(6)
    })

    it('needs a session and a valid query', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/rating' })).statusCode).toBe(401)
      expect((await call('gamma', 'GET', '/api/rating?period=year')).statusCode).toBe(400)
      expect((await call('gamma', 'GET', '/api/rating?at=nope')).statusCode).toBe(400)
    })
  })

  describe('top five of the week', () => {
    beforeAll(() => seedWeek('2026-10-26'))

    const generalMessages = async () =>
      (await call('gamma', 'GET', '/api/chats/general/messages')).json<MessagesPage>().messages.filter((m) => m.kind === 'top_five')
    const topFiveNotes = (userId: string) =>
      testDb.db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.event, 'top_five')))

    it('waits for 16:00 on Friday, posts once, and does nothing on a second tick', async () => {
      await scheduler.tick(at('2026-10-30', '15:59'))
      await scheduler.tick(at('2026-10-29', '17:00')) // Thursday
      expect(await generalMessages()).toHaveLength(0)

      await scheduler.tick(at('2026-10-30', '16:00'))
      await scheduler.tick(at('2026-10-30', '16:01'))
      await scheduler.tick(at('2026-10-30', '18:30'))

      const posted = await generalMessages()
      expect(posted).toHaveLength(1)
      const message = posted[0]!
      expect(message).toMatchObject({ authorId: null, kind: 'top_five', taskId: null, chatKey: 'general' })
      const payload = message.payload as TopFivePayload
      expect(payload).toMatchObject({ from: '2026-10-26', to: '2026-10-30' })
      expect(payload.rows.map((r) => [r.userId, r.place, r.points])).toEqual([
        [ids.beta, 1, 20],
        [ids.delta, 2, 12],
        [ids.alpha, 3, 12],
        [ids.owner, 4, 2],
      ])
      expect(message.body).toBe('Пятёрка недели: 1. beta Борисов — 20; 2. delta Абрамов — 12; 3. alpha Яковлев — 12; 4. owner Собственников — 2')
    })

    it('counts as unread for everyone, and nobody can edit or delete it', async () => {
      const [message] = await generalMessages()
      for (const who of ['owner', 'alpha', 'beta', 'gamma'] as Who[]) {
        expect((await call(who, 'GET', '/api/chats/unread')).json<UnreadDto>().general, who).toBe(2) // the top five and the poll card (a late tick opens the poll on Thursday)
      }
      expect((await call('owner', 'PATCH', `/api/messages/${message!.id}`, { body: 'x' })).statusCode).toBe(403)
      expect((await call('owner', 'DELETE', `/api/messages/${message!.id}`)).statusCode).toBe(403)
    })

    it('notifies every active user once, and links to the general chat', async () => {
      for (const who of ['owner', 'alpha', 'beta', 'delta', 'gamma', 'omega'] as Who[]) {
        const rows = await topFiveNotes(ids[who])
        expect(rows, who).toHaveLength(1)
        expect(rows[0]!.payload).toMatchObject({ title: 'Итоги недели', url: '/?chat=general' })
      }
      expect(await topFiveNotes(ids.off)).toHaveLength(0)
      const feed = (await call('gamma', 'GET', '/api/notifications')).json<NotificationsPage>().items
      expect(feed.filter((n) => n.kind === 'top_five')).toHaveLength(1)
    })

    it('a holiday Friday moves the announcement to the last working day (1 May 2026 is a day off)', async () => {
      await doneTask('alpha', '2026-04-30', '2026-04-28')
      await scheduler.tick(at('2026-04-30', '15:00'))
      await scheduler.tick(at('2026-05-01', '16:30')) // the holiday itself: not the day
      expect(await testDb.db.select().from(messages).where(eq(messages.kind, 'top_five'))).toHaveLength(1)

      await scheduler.tick(at('2026-04-30', '16:00'))
      const all = await testDb.db.select().from(messages).where(eq(messages.kind, 'top_five'))
      expect(all).toHaveLength(2)
      const week = all.find((m) => (m.payload as unknown as TopFivePayload).from === '2026-04-27')
      expect(week).toMatchObject({ authorId: null })
      expect((week!.payload as unknown as TopFivePayload).rows).toMatchObject([{ userId: ids.alpha, place: 1, points: 12 }])
    })

    it('stays quiet when nobody has points in the week', async () => {
      await scheduler.tick(at('2026-09-11', '16:00'))
      expect(await testDb.db.select().from(messages).where(eq(messages.kind, 'top_five'))).toHaveLength(2)
    })
  })
})
