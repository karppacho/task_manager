import { isWorkday, moscowParts, type ColleaguePollDto, type ColleaguePollPayload, type ColleaguePollResponse, type MessageDto, type RatingDto } from '@task-manager/shared/model'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { colleaguePollDirectionTally, colleaguePollTally, colleaguePollVoters, colleaguePolls, messages, users, weeklyRatingPublications } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { ChatService } from '../chats/service'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { insertNotifications } from '../notifications/service'
import type { Conn } from '../tasks/repository'
import { lastWorkdayOfWeek, weekBounds } from './calc'
import { isTopFiveTime } from './topfive'

/** Moscow time the poll opens on Wednesday (or on the first working day after it). */
export const POLL_OPEN_TIME = '12:00'
const DAY_MS = 86_400_000

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

/** The day the week's poll opens: Wednesday, else the next working day up to Friday; null when none is left. */
export function pollOpenDay(weekFrom: string): string | null {
  for (let i = 2; i <= 4; i += 1) if (isWorkday(addDays(weekFrom, i))) return addDays(weekFrom, i)
  return null
}

/**
 * True from the opening moment until the top five closes the week: from 12:00 of the opening day to the
 * top five's moment on the week's last working day. A missed minute is caught up by the next tick.
 */
export function isPollTime(now: Date): boolean {
  const { date, time } = moscowParts(now)
  const week = weekBounds(date)
  const openDay = pollOpenDay(week.from)
  const lastDay = lastWorkdayOfWeek(date)
  if (!openDay || !lastDay || date < openDay || date > lastDay) return false
  if (date === openDay && time < POLL_OPEN_TIME) return false
  return !isTopFiveTime(now)
}

export interface PollOpenResult {
  card?: MessageDto
  opened: boolean
  /** Users with a new notification, for Notifier.afterCommit. */
  notified: string[]
}

/**
 * Opens this week's poll: the row, a tally row per active user, the card in the general chat and a
 * notification for everyone. Once per week (week_from is unique). Call inside a transaction holding the
 * scheduler lock; `force` skips the time checks (the CLI).
 */
export async function openPoll(tx: Conn, now: Date, chats: ChatService, options: { force?: boolean } = {}): Promise<PollOpenResult> {
  const week = weekBounds(moscowParts(now).date)
  if (!options.force && !isPollTime(now)) return { opened: false, notified: [] }
  const [posted] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.kind, 'top_five'), sql`${messages.payload}->>'from' = ${week.from}`))
    .limit(1)
  if (posted) return { opened: false, notified: [] }
  const [poll] = await tx.insert(colleaguePolls).values({ weekFrom: week.from }).onConflictDoNothing().returning()
  if (!poll) return { opened: false, notified: [] }

  const active = await tx.select({ id: users.id }).from(users).where(isNull(users.disabledAt))
  if (active.length > 0) {
    await tx.insert(colleaguePollTally).values(active.map((user) => ({ pollId: poll.id, candidateId: user.id }))).onConflictDoNothing()
  }
  const payload: ColleaguePollPayload = { pollId: poll.id, weekFrom: week.from }
  const card = await chats.postSystem({ kind: 'colleague_poll', payload, body: 'Опрос коллег: кто самый продуктивный на этой неделе?' }, tx)
  const notified = await insertNotifications(
    tx,
    active.map((user) => ({
      userId: user.id,
      kind: 'colleague_poll' as const,
      taskId: null,
      title: 'Опрос коллег',
      body: 'Кто самый продуктивный на этой неделе? Проголосуйте в опросе коллег.',
      dedupeKey: `colleague_poll:${week.from}`,
      meta: { event: 'colleague_poll', weekFrom: week.from },
    })),
  )
  return { opened: true, notified, card }
}

/**
 * Closes the week's poll (inside the top five's transaction) and returns the winner: most votes; a tie goes
 * to whoever is higher in the week's rating, then to the last name. Null when nobody voted or there is no poll.
 * An already closed poll keeps its winner (a repeated top five).
 */
export async function closePoll(tx: Conn, weekFrom: string, rating: RatingDto): Promise<string | null> {
  const [poll] = await tx.select().from(colleaguePolls).where(eq(colleaguePolls.weekFrom, weekFrom)).for('update')
  if (!poll) return null
  if (poll.closedAt) return poll.winnerId

  const tally = await tx
    .select({ id: colleaguePollTally.candidateId, votes: colleaguePollTally.votes, lastName: users.lastName })
    .from(colleaguePollTally)
    .innerJoin(users, eq(users.id, colleaguePollTally.candidateId))
    .where(and(eq(colleaguePollTally.pollId, poll.id), isNull(users.disabledAt)))
  const winnerId = pollWinner(tally, rating)
  await tx.update(colleaguePolls).set({ closedAt: sql`now()`, winnerId }).where(eq(colleaguePolls.id, poll.id))
  return winnerId
}

export function pollWinner(tally: { id: string; votes: number; lastName: string }[], rating: RatingDto): string | null {
  const place = new Map(rating.rows.map((row) => [row.userId, row.place]))
  const [best] = tally
    .filter((row) => row.votes > 0)
    .sort(
      (a, b) =>
        b.votes - a.votes ||
        (place.get(a.id) ?? Infinity) - (place.get(b.id) ?? Infinity) ||
        a.lastName.localeCompare(b.lastName, 'ru') || a.id.localeCompare(b.id),
    )
  return best?.id ?? null
}

/**
 * A CLI repair for a prematurely closed, unpublished poll. Existing votes survive and a published
 * week is immutable even when the CLI is run again.
 */
export async function reopenPoll(tx: Conn, now: Date): Promise<boolean> {
  const weekFrom = weekBounds(moscowParts(now).date).from
  const [poll] = await tx.select().from(colleaguePolls).where(eq(colleaguePolls.weekFrom, weekFrom)).for('update')
  if (!poll?.closedAt) return false
  const [published] = await tx.select({ key: weeklyRatingPublications.audienceKey }).from(weeklyRatingPublications)
    .where(eq(weeklyRatingPublications.weekFrom, weekFrom)).limit(1)
  if (published) return false
  await tx.update(colleaguePolls).set({ closedAt: null, winnerId: null }).where(eq(colleaguePolls.id, poll.id))
  return true
}

const toDto = (poll: typeof colleaguePolls.$inferSelect, voted: boolean): ColleaguePollDto => ({
  id: poll.id,
  weekFrom: poll.weekFrom,
  openedAt: poll.openedAt.toISOString(),
  closedAt: poll.closedAt?.toISOString() ?? null,
  voted,
  winnerId: poll.winnerId,
})

/** This week's poll (Moscow) as the viewer sees it, or null before it opens. */
export async function currentPoll(conn: Conn, viewerId: string, now: Date): Promise<ColleaguePollResponse> {
  if ('$client' in conn) return conn.transaction(tx => currentPoll(tx, viewerId, now), { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const [poll] = await conn.select().from(colleaguePolls).where(eq(colleaguePolls.weekFrom, weekBounds(moscowParts(now).date).from))
  if (!poll) return { poll: null }
  const [vote] = await conn
    .select({ userId: colleaguePollVoters.userId })
    .from(colleaguePollVoters)
    .where(and(eq(colleaguePollVoters.pollId, poll.id), eq(colleaguePollVoters.userId, viewerId)))
  const org = await loadOrg(conn)
  const candidateIds = poll.closedAt || vote ? [] : [...org.viewerScopeOf(viewerId)].filter(id => id !== viewerId && org.isActive(id))
  const dto = toDto(poll, Boolean(vote))
  const direction = org.directionRootOf(viewerId)
  if (poll.closedAt && direction !== null) {
    const [publication] = await conn.select({ payload: weeklyRatingPublications.payload }).from(weeklyRatingPublications)
      .where(and(eq(weeklyRatingPublications.weekFrom, poll.weekFrom), eq(weeklyRatingPublications.audienceKey, direction)))
    dto.winnerId = publication?.payload.colleagues?.userId ?? null
  }
  return { poll: dto, candidateIds, audienceRootId: direction }
}

/**
 * One anonymous vote. Nothing but «this person voted» is stored for the voter, and one UPDATE touches every
 * tally row of the poll (+1 for the candidate, +0 for the rest), so the rows share an xmin and give nothing away.
 */
export async function castVote(db: Db, voterId: string, candidateId: string, now: Date, expectedPollId?: string): Promise<ColleaguePollResponse> {
  if (candidateId === voterId) throw apiError(403, 'forbidden', { message: 'За себя голосовать нельзя' })
  return db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    // The row lock orders a vote against the top five closing the poll.
    const [poll] = await tx
      .select()
      .from(colleaguePolls)
      .where(eq(colleaguePolls.weekFrom, weekBounds(moscowParts(now).date).from))
      .for('update')
    if (!poll) throw apiError(404, 'not_found', { message: 'Опрос ещё не открыт' })
    if (expectedPollId !== undefined && poll.id !== expectedPollId) {
      throw apiError(409, 'conflict', { message: 'Начался другой опрос. Откройте текущий опрос и выберите коллегу заново.' })
    }
    if (poll.closedAt) throw apiError(409, 'conflict', { message: 'Опрос закрыт' })

    const org = await loadOrg(tx)
    if (!org.isActive(voterId) || !org.isActive(candidateId) || !org.viewerScopeOf(voterId).has(candidateId)) {
      throw apiError(400, 'validation', { message: 'Выберите действующего сотрудника из списка опроса' })
    }

    const inserted = await tx.insert(colleaguePollVoters).values({ pollId: poll.id, userId: voterId }).onConflictDoNothing().returning()
    if (inserted.length === 0) throw apiError(409, 'conflict', { message: 'Вы уже проголосовали' })

    // People who joined after the poll opened.
    await tx.execute(sql`
      insert into colleague_poll_tally (poll_id, candidate_id)
      select ${poll.id}, id from users where disabled_at is null
      on conflict do nothing`)
    await tx
      .update(colleaguePollTally)
      .set({ votes: sql`${colleaguePollTally.votes} + (${colleaguePollTally.candidateId} = ${candidateId})::int` })
      .where(eq(colleaguePollTally.pollId, poll.id))
    const direction = org.directionRootOf(voterId)
    if (direction !== null) {
      // Write all active candidates together, including people who joined mid-week.
      // The direction tally contains neither voter IDs nor individual ballots.
      const candidates = [...org.viewerScopeOf(voterId)].filter(id => org.isActive(id))
      await tx.insert(colleaguePollDirectionTally)
        .values(candidates.map(id => ({ pollId: poll.id, directionId: direction, candidateId: id }))).onConflictDoNothing()
      await tx.update(colleaguePollDirectionTally)
        .set({ votes: sql`${colleaguePollDirectionTally.votes} + (${colleaguePollDirectionTally.candidateId} = ${candidateId})::int` })
        .where(and(eq(colleaguePollDirectionTally.pollId, poll.id), eq(colleaguePollDirectionTally.directionId, direction)))
    }
    return { poll: toDto(poll, true), candidateIds: [] }
  })
}
