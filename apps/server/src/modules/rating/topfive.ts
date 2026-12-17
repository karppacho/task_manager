import { moscowParts, type MessageDto, type RatingDto, type TopFivePayload } from '@task-manager/shared/model'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { colleaguePollDirectionTally, colleaguePolls, messages, users, weeklyRatingPublications } from '../../db/schema'
import { ChatService } from '../chats/service'
import { insertNotifications } from '../notifications/service'
import type { Conn } from '../tasks/repository'
import { lastWorkdayOfWeek, rankRating, weekBounds } from './calc'
import { closePoll, pollWinner } from './poll'
import { loadOrg } from '../org/org'
import { loadRating, nameMap } from './service'

export const TOP_FIVE_SIZE = 5
/** Moscow time of the announcement on the last working day of the week. */
export const TOP_FIVE_TIME = '16:00'

/** True on the last working day of the Mon–Fri week, from 16:00 Moscow (the rest of that day included). */
export function isTopFiveTime(now: Date): boolean {
  const { date, time } = moscowParts(now)
  return lastWorkdayOfWeek(date) === date && time >= TOP_FIVE_TIME
}

export interface TopFiveResult {
  /** False when this week's top five is already out, or nobody has points yet. */
  cards?: MessageDto[]
  posted: boolean
  /** Users with a new notification, for Notifier.afterCommit. */
  notified: string[]
}

/** The scheduler/CLI serialize publication. Forced early publication also honours the frozen week. */
export async function postTopFive(tx: Conn, now: Date, chats: ChatService, _options: { force?: boolean } = {}): Promise<TopFiveResult> {
  const today = moscowParts(now).date
  const week = weekBounds(today)
  const [existing] = await tx.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.kind, 'top_five'), sql`${messages.payload}->>'from' = ${week.from}`)).limit(1)
  if (existing) return { posted: false, notified: [] }

  const company = await loadRating(tx, 'week', today, now)
  const companyWinner = await closePoll(tx, week.from, company)
  if (!company.rows.length && !companyWinner) return { posted: false, notified: [] }
  const org = await loadOrg(tx)
  const names = await nameMap(tx)
  const name = (id: string) => names.get(id) ?? 'Сотрудник'
  const people = await tx.select({ id: users.id, lastName: users.lastName }).from(users).where(isNull(users.disabledAt))
  const scores = new Map(company.rows.map(row => [row.userId, row]))
  const directionVotes = await tx.select({ direction: colleaguePollDirectionTally.directionId, id: users.id, lastName: users.lastName, votes: colleaguePollDirectionTally.votes })
    .from(colleaguePollDirectionTally).innerJoin(users, eq(users.id, colleaguePollDirectionTally.candidateId))
    .innerJoin(colleaguePolls, eq(colleaguePolls.id, colleaguePollDirectionTally.pollId))
    .where(and(eq(colleaguePolls.weekFrom, week.from), isNull(users.disabledAt)))
  const audiences = new Map<string, string[]>([['company', []]])
  for (const person of people) {
    const key = org.directionRootOf(person.id) ?? 'company'
    const recipients = audiences.get(key) ?? []
    recipients.push(person.id)
    audiences.set(key, recipients)
  }
  const cards: MessageDto[] = []
  const drafts = []
  for (const [key, recipients] of audiences) {
    const members = key === 'company' ? null : org.subtreeOf(key)
    const inScope = members ? people.filter(person => members.has(person.id)) : people
    const rating: RatingDto = key === 'company' ? company : { ...company, ...rankRating(scores, inScope) }
    const winner = key === 'company' ? companyWinner : pollWinner(directionVotes.filter(vote => vote.direction === key), rating)
    const top = rating.rows.slice(0, TOP_FIVE_SIZE)
    if (!top.length && !winner) continue
    const payload: TopFivePayload = {
      from: week.from, to: today,
      rows: top.map(({ userId, place, points }) => ({ userId, place, points })),
      ...(winner ? { colleagues: { userId: winner } } : {}),
    }
    const [publication] = await tx.insert(weeklyRatingPublications).values({
      weekFrom: week.from, audienceKey: key, publishedAt: now, payload,
    }).onConflictDoNothing().returning({ key: weeklyRatingPublications.audienceKey })
    if (!publication) continue
    const body = [
      top.length ? `Пятёрка недели: ${top.map(row => `${row.place}. ${name(row.userId)} — ${row.points}`).join('; ')}` : '',
      winner ? `Победитель недели по мнению коллег: ${name(winner)}` : '',
    ].filter(Boolean).join('. ')
    cards.push(await chats.postSystem({ kind: 'top_five', payload, body }, tx, key))
    for (const userId of recipients) drafts.push({
      userId, kind: 'top_five' as const, taskId: null, title: 'Итоги недели', body,
      dedupeKey: `top5:${week.from}`, meta: { event: 'top_five', from: week.from, to: today, audienceKey: key },
    })
  }
  return { posted: cards.length > 0, cards, notified: await insertNotifications(tx, drafts) }
}
