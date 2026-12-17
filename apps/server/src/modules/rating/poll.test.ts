import { randomBytes } from 'node:crypto'
import type { ColleaguePollPayload, ColleaguePollResponse, MessagesPage, NotificationsPage, TopFivePayload } from '@task-manager/shared/model'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { colleaguePollTally, colleaguePollVoters, colleaguePolls, notifications, sessions, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { ChatService } from '../chats/service'
import { Notifier } from '../notifications/dispatcher'
import { Scheduler } from '../notifications/scheduler'
import { isPollTime, pollOpenDay, reopenPoll } from './poll'
import { postTopFive } from './topfive'

type Who = 'owner' | 'alpha' | 'beta' | 'delta' | 'gamma' | 'omega' | 'off'

const config = loadConfig({ NODE_ENV: 'test' })
const at = (date: string, time = '12:00') => new Date(`${date}T${time}:00+03:00`)

describe('poll calendar', () => {
  it('opens on Wednesday, else on the next working day of the week', () => {
    expect(pollOpenDay('2026-10-26')).toBe('2026-10-28')
    expect(pollOpenDay('2026-11-02')).toBe('2026-11-05') // Wednesday 4 Nov is a day off
    expect(pollOpenDay('2027-11-01')).toBe('2027-11-03')
  })

  it('is on from 12:00 of the opening day until the top five of the last working day', () => {
    expect(isPollTime(at('2026-10-28', '11:59'))).toBe(false)
    expect(isPollTime(at('2026-10-28', '12:00'))).toBe(true)
    expect(isPollTime(at('2026-10-30', '15:59'))).toBe(true)
    expect(isPollTime(at('2026-10-30', '16:00'))).toBe(false)
    expect(isPollTime(at('2026-10-31', '12:00'))).toBe(false) // Saturday
    expect(isPollTime(at('2026-11-04', '13:00'))).toBe(false) // the day off
    expect(isPollTime(at('2026-11-05', '12:00'))).toBe(true)
    // The last working day is Wednesday itself: 12:00 to 16:00.
    expect(isPollTime(at('2027-11-03', '15:59'))).toBe(true)
    expect(isPollTime(at('2027-11-03', '16:00'))).toBe(false)
  })
})

describe.skipIf(!TEST_DATABASE_URL)('colleague poll', { timeout: 30_000 }, () => {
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
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 5 * 365 * 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  afterEach(() => {
    vi.useRealTimers()
  })

  afterAll(async () => {
    vi.useRealTimers()
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  /** The routes read the wall clock: pin it (only Date, so the database driver keeps its timers). */
  const clock = (date: string, time: string) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at(date, time))
  }
  const call = (who: Who, method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] } })
  const vote = (who: Who, candidate: Who | string) =>
    call(who, 'POST', '/api/rating/poll/vote', { candidateId: candidate in ids ? ids[candidate as Who] : candidate })
  const poll = async (who: Who) => (await call(who, 'GET', '/api/rating/poll')).json<ColleaguePollResponse>().poll
  const generalCards = async (kind: 'top_five' | 'colleague_poll') =>
    (await call('gamma', 'GET', '/api/chats/general/messages')).json<MessagesPage>().messages.filter((m) => m.kind === kind)
  const pollNotes = (userId: string) =>
    testDb.db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.event, 'colleague_poll')))
  const pollRows = () => testDb.db.select().from(colleaguePolls)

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
  /** beta 20, delta 12, alpha 12, owner 2 (own task, as in rating.test.ts). */
  async function seedWeek(monday: string) {
    const day = (n: number) => new Date(Date.parse(`${monday}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
    await doneTask('alpha', day(4), day(2))
    await doneTask('delta', day(4), day(1))
    await doneTask('beta', day(3), day(3))
    await doneTask('beta', day(3), day(3))
    await doneTask('owner', day(0), day(2))
  }

  describe('week of 26 Oct 2026', () => {
    beforeAll(() => seedWeek('2026-10-26'))

    it('is not there before Wednesday 12:00: no row, no card, no vote', async () => {
      clock('2026-10-28', '11:59')
      await scheduler.tick(at('2026-10-28', '11:59'))
      await scheduler.tick(at('2026-10-27', '15:00'))
      expect(await pollRows()).toHaveLength(0)
      expect(await poll('gamma')).toBeNull()
      expect(await generalCards('colleague_poll')).toHaveLength(0)
      expect((await vote('gamma', 'delta')).statusCode).toBe(404)
    })

    it('opens at 12:00 once: a card in the general chat, a notification per active user', async () => {
      await scheduler.tick(at('2026-10-28', '12:00'))
      await scheduler.tick(at('2026-10-28', '12:01'))
      await scheduler.tick(at('2026-10-29', '10:00'))

      const rows = await pollRows()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ weekFrom: '2026-10-26', closedAt: null, winnerId: null })
      const cards = await generalCards('colleague_poll')
      expect(cards).toHaveLength(1)
      expect(cards[0]).toMatchObject({ authorId: null, kind: 'colleague_poll', body: 'Опрос коллег: кто самый продуктивный на этой неделе?' })
      expect(cards[0]!.payload as ColleaguePollPayload).toEqual({ pollId: rows[0]!.id, weekFrom: '2026-10-26' })

      for (const who of ['owner', 'alpha', 'beta', 'delta', 'gamma', 'omega'] as Who[]) {
        const notes = await pollNotes(ids[who])
        expect(notes, who).toHaveLength(1)
        expect(notes[0]!.payload).toMatchObject({ title: 'Опрос коллег', url: '/?chat=general' })
      }
      expect(await pollNotes(ids.off)).toHaveLength(0)
      // A tally row per active user, all at zero.
      const tally = await testDb.db.select().from(colleaguePollTally).where(eq(colleaguePollTally.pollId, rows[0]!.id))
      expect(tally).toHaveLength(6)
      expect(tally.every((row) => row.votes === 0)).toBe(true)
    })

    it('GET shows the poll with voted=false', async () => {
      clock('2026-10-28', '13:00')
      expect(await poll('gamma')).toMatchObject({ weekFrom: '2026-10-26', closedAt: null, voted: false, winnerId: null })
      expect((await app.inject({ method: 'GET', url: '/api/rating/poll' })).statusCode).toBe(401)
    })

    it('rejects a vote for oneself (403), a disabled person or a stranger (400), a bad body (400)', async () => {
      clock('2026-10-28', '13:00')
      const self = await vote('gamma', 'gamma')
      expect(self.statusCode).toBe(403)
      expect(self.json()).toMatchObject({ error: 'forbidden', message: 'За себя голосовать нельзя' })
      expect((await vote('gamma', 'off')).statusCode).toBe(400)
      expect((await vote('gamma', '11111111-1111-4111-8111-111111111111')).statusCode).toBe(400)
      expect((await call('gamma', 'POST', '/api/rating/poll/vote', { candidateId: 'x' })).statusCode).toBe(400)
      expect(await testDb.db.select().from(colleaguePollVoters)).toHaveLength(0)
    })

    it('a vote is counted once; the owner can be voted for; the second vote is 409', async () => {
      clock('2026-10-28', '13:00')
      const first = await vote('gamma', 'delta')
      expect(first.statusCode, first.body).toBe(200)
      // The answer says only that the viewer has voted.
      expect(first.json<ColleaguePollResponse>().poll).toEqual({
        id: expect.any(String),
        weekFrom: '2026-10-26',
        openedAt: expect.any(String),
        closedAt: null,
        voted: true,
        winnerId: null,
      })
      expect(first.body).not.toContain(ids.delta)
      expect(await poll('gamma')).toMatchObject({ voted: true })
      expect(await poll('alpha')).toMatchObject({ voted: false })

      const again = await vote('gamma', 'alpha')
      expect(again.statusCode).toBe(409)
      expect(again.json()).toMatchObject({ error: 'conflict', message: 'Вы уже проголосовали' })

      expect((await vote('owner', 'delta')).statusCode).toBe(200)
      expect((await vote('omega', 'owner')).statusCode).toBe(200) // the owner as candidate
      expect((await vote('beta', 'owner')).statusCode).toBe(200)
    })

    it('stores no voter–candidate pair: voters hold two columns, every tally row of the poll shares one xmin', async () => {
      const [row] = await pollRows()
      const voterColumns = await testDb.db.execute<{ column_name: string }>(
        sql`select column_name from information_schema.columns where table_name = 'colleague_poll_voters'`,
      )
      expect(voterColumns.rows.map((r) => r.column_name).sort()).toEqual(['poll_id', 'user_id'])
      const voters = await testDb.db.select().from(colleaguePollVoters).where(eq(colleaguePollVoters.pollId, row!.id))
      expect(voters.map((v) => v.userId).sort()).toEqual([ids.gamma, ids.owner, ids.omega, ids.beta].sort())

      const xmins = await testDb.db.execute<{ n: string }>(
        sql`select count(distinct xmin::text) as n from colleague_poll_tally where poll_id = ${row!.id}`,
      )
      expect(Number(xmins.rows[0]!.n)).toBe(1)
      const tally = await testDb.db.select().from(colleaguePollTally).where(eq(colleaguePollTally.pollId, row!.id))
      expect(Object.fromEntries(tally.map((t) => [t.candidateId, t.votes]))).toMatchObject({
        [ids.delta]: 2,
        [ids.owner]: 2,
        [ids.alpha]: 0,
      })
    })

    it('a newcomer after the opening still gets a row and can be voted for', async () => {
      clock('2026-10-28', '14:00')
      const [late] = await testDb.db
        .insert(users)
        .values({ login: 'late', firstName: 'late', lastName: 'Поздняков', role: 'member', passwordHash: 'x' })
        .returning()
      expect((await vote('alpha', late!.id)).statusCode).toBe(200)
      const [row] = await pollRows()
      const tally = await testDb.db.select().from(colleaguePollTally).where(eq(colleaguePollTally.pollId, row!.id))
      expect(tally.find((t) => t.candidateId === late!.id)?.votes).toBe(1)
      const xmins = await testDb.db.execute<{ n: string }>(
        sql`select count(distinct xmin::text) as n from colleague_poll_tally where poll_id = ${row!.id}`,
      )
      expect(Number(xmins.rows[0]!.n)).toBe(1)
      // Take the newcomer's vote back out of the way of the tie below.
      await testDb.db.update(colleaguePollTally).set({ votes: 0 }).where(eq(colleaguePollTally.candidateId, late!.id))
      await testDb.db.delete(users).where(eq(users.id, late!.id))
    })

    it('the top five closes the poll; a tie goes to the higher place of the week, no vote counts in the card', async () => {
      // Votes now: delta 2 (gamma, owner), owner 2 (omega, beta): a tie on votes.
      clock('2026-10-30', '15:00')
      await scheduler.tick(at('2026-10-30', '16:00'))

      const [row] = await pollRows()
      expect(row!.closedAt).not.toBeNull()
      // delta and owner both have 2: delta is 2nd in the rating, the owner 4th.
      expect(row!.winnerId).toBe(ids.delta)

      const [card] = await generalCards('top_five')
      const payload = card!.payload as TopFivePayload
      expect(payload.colleagues).toEqual({ userId: ids.delta })
      expect(payload.rows).toHaveLength(4)
      expect(card!.body).toBe(
        'Пятёрка недели: 1. beta Борисов — 20; 2. delta Абрамов — 12; 3. alpha Яковлев — 12; 4. owner Собственников — 2. Победитель недели по мнению коллег: delta Абрамов',
      )
      expect(JSON.stringify(card)).not.toMatch(/votes/i)
      const [push] = await testDb.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, ids.gamma), eq(notifications.event, 'top_five')))
      expect(push!.payload).toMatchObject({ event: 'top_five', from: '2026-10-26' })
      // The bell uses the publication for the current audience even when the queued body is stale.
      await testDb.db.update(notifications).set({ payload: { ...push!.payload, body: 'Прежний текст' } }).where(eq(notifications.id, push!.id))
      const feed = await call('gamma', 'GET', '/api/notifications')
      expect(feed.statusCode).toBe(200)
      expect(feed.json<NotificationsPage>().items.find(note => note.id === push!.id)).toMatchObject({ kind: 'top_five', body: card!.body })
    })

    it('after closing: GET shows winner and closedAt, a vote is 409 «Опрос закрыт»', async () => {
      clock('2026-10-30', '17:00')
      expect(await poll('delta')).toMatchObject({ closedAt: expect.any(String), winnerId: ids.delta, voted: false })
      const late = await vote('delta', 'beta')
      expect(late.statusCode).toBe(409)
      expect(late.json()).toMatchObject({ error: 'conflict', message: 'Опрос закрыт' })
    })

    it('a repeated top five (force) keeps the winner already chosen', async () => {
      await testDb.db.update(colleaguePollTally).set({ votes: sql`case when candidate_id = ${ids.owner} then 9 else votes end` })
      const result = await testDb.db.transaction((tx) => postTopFive(tx, at('2026-10-30', '18:00'), new ChatService(testDb.db), { force: true }))
      expect(result.posted).toBe(false)
      const cards = await generalCards('top_five')
      expect(cards).toHaveLength(1)
      expect((cards.at(-1)!.payload as TopFivePayload).colleagues).toEqual({ userId: ids.delta })
    })

    it('keeps published results and voter participation immutable on CLI reopen', async () => {
      clock('2026-10-30', '18:30')
      expect(await testDb.db.transaction(tx => reopenPoll(tx, at('2026-10-30', '18:30')))).toBe(false)
      const [row] = await pollRows()
      expect(row?.closedAt).not.toBeNull()
      expect(row?.winnerId).toBe(ids.delta)
      expect(await testDb.db.select().from(colleaguePollVoters).where(eq(colleaguePollVoters.pollId, row!.id))).not.toHaveLength(0)
      expect((await vote('gamma', 'beta')).statusCode).toBe(409)
    })
  })

  describe('week of 2 Nov 2026 (Wednesday is a day off)', () => {
    it('opens on Thursday at 12:00, not on the holiday', async () => {
      await scheduler.tick(at('2026-11-04', '13:00'))
      await scheduler.tick(at('2026-11-05', '11:59'))
      expect((await pollRows()).filter((p) => p.weekFrom === '2026-11-02')).toHaveLength(0)
      await scheduler.tick(at('2026-11-05', '12:00'))
      expect((await pollRows()).filter((p) => p.weekFrom === '2026-11-02')).toHaveLength(1)
    })
  })

  describe('week of 9 Nov 2026 (no points, a missed minute)', () => {
    it('is caught up by a later tick on Thursday', async () => {
      await scheduler.tick(at('2026-11-12', '10:00'))
      const rows = (await pollRows()).filter((p) => p.weekFrom === '2026-11-09')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.openedAt).toBeInstanceOf(Date)
    })

    it('a tie on votes without places goes to the last name; with no points the winner is published alone', async () => {
      clock('2026-11-12', '11:00')
      expect((await vote('alpha', 'omega')).statusCode).toBe(200)
      expect((await vote('beta', 'gamma')).statusCode).toBe(200)
      const before = (await generalCards('top_five')).length
      await scheduler.tick(at('2026-11-13', '16:00'))
      const row = (await pollRows()).find((p) => p.weekFrom === '2026-11-09')!
      expect(row.closedAt).not.toBeNull()
      expect(row.winnerId).toBe(ids.gamma) // Громов before Омегин
      const cards = await generalCards('top_five')
      expect(cards).toHaveLength(before + 1)
      const published = cards.filter(card => (card.payload as TopFivePayload).from === '2026-11-09')
      expect(published).toHaveLength(1)
      expect(published[0]!.payload).toMatchObject({ rows: [], colleagues: { userId: ids.gamma } })
      // The closed week does not open a second poll later.
      await scheduler.tick(at('2026-11-13', '17:00'))
      expect((await pollRows()).filter((p) => p.weekFrom === '2026-11-09')).toHaveLength(1)
    })
  })

  describe('week of 16 Nov 2026 (nobody votes)', () => {
    beforeAll(() => seedWeek('2026-11-16'))

    it('closes with no winner and the top five has no sixth row', async () => {
      await scheduler.tick(at('2026-11-18', '12:00'))
      await scheduler.tick(at('2026-11-20', '16:00'))
      const row = (await pollRows()).find((p) => p.weekFrom === '2026-11-16')!
      expect(row.closedAt).not.toBeNull()
      expect(row.winnerId).toBeNull()
      const cards = await generalCards('top_five')
      const card = cards.find((c) => (c.payload as TopFivePayload).from === '2026-11-16')!
      expect((card.payload as TopFivePayload).colleagues).toBeUndefined()
      expect(card.body).not.toContain('по мнению коллег')
    })
  })
})
