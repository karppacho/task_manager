import {
  calculatePulse,
  calculatePulseForPeriod,
  AnalyticsQuery,
  PeriodSelection,
  type PulseRangeDto,
  type PulsePersonRangeDto,
  canSeePulse,
  moscowParts,
  pulseBounds,
  type Actor,
  type PulseDto,
  type PulsePeriod,
  type PulsePersonDto,
} from '@task-manager/shared/model'
import { inArray, isNull } from 'drizzle-orm'
import { taskAdditionalResponsibles, taskEvents, tasks, users } from '../../db/schema'
import { loadOrg } from '../org/org'
import { toHhmm } from '../tasks/mapping'
import type { Conn } from '../tasks/repository'

// Pulse and workload: loads the rows, calculatePulse (shared) counts, and the viewer's right to see each
// person (canSeePulse) decides who is in the answer.

/** The history the pulse reads; the «увидел» mark (seen_at) is not used. */
const PULSE_EVENTS = [
  'task_created',
  'task_updated',
  'task_started',
  'task_declined',
  'task_completed',
  'task_cancelled',
  'task_reopened',
  'task_submitted',
  'task_returned',
  'due_changed',
]

async function factsFor(conn: Conn) {
  const taskRows = await conn.select().from(tasks)
  const additional = new Map<string, string[]>()
  for (const row of await conn.select().from(taskAdditionalResponsibles)) {
    const ids = additional.get(row.taskId) ?? []
    ids.push(row.userId)
    additional.set(row.taskId, ids)
  }
  const eventRows = await conn
    .select({ id: taskEvents.id, taskId: taskEvents.taskId, actorId: taskEvents.actorId, type: taskEvents.type, payload: taskEvents.payload, at: taskEvents.at })
    .from(taskEvents)
    .where(inArray(taskEvents.type, PULSE_EVENTS))
  return {
    tasks: taskRows.map((row) => ({
      id: row.id,
      responsibleId: row.responsibleId,
      responsibleIds: [row.responsibleId, ...(additional.get(row.id) ?? [])],
      status: row.status,
      priority: row.priority,
      dueDate: row.dueDate,
      dueTime: toHhmm(row.dueTime),
      declinedAt: row.declinedAt ? row.declinedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    })),
    events: eventRows.map((row) => ({ ...row, at: row.at.toISOString() })),
  }
}

async function figuresFor(conn: Conn, ids: string[], period: PulsePeriod, day: string, now: Date) {
  if (ids.length === 0) return []
  return calculatePulse({ ...await factsFor(conn), period, at: day, now, userIds: ids })
}

/** The pulse of everyone active whose pulse the viewer sees (themselves included) for the period containing `at`. */
export async function loadPulse(conn: Conn, viewer: Actor, period: PulsePeriod, at: string | undefined, now: Date): Promise<PulseDto> {
  const day = at ?? moscowParts(now).date
  const org = await loadOrg(conn)
  const active = await conn.select({ id: users.id }).from(users).where(isNull(users.disabledAt))
  const visible = active.map((row) => row.id).filter((id) => canSeePulse(org, viewer, id))
  const { from, to } = pulseBounds(period, day)
  return { period, from, to, people: await figuresFor(conn, visible, period, day, now) }
}

/** One person's pulse; null when the viewer does not see it (the route answers 404, as for a person who does not exist). */
export async function loadPersonPulse(
  conn: Conn,
  viewer: Actor,
  userId: string,
  period: PulsePeriod,
  at: string | undefined,
  now: Date,
): Promise<PulsePersonDto | null> {
  const day = at ?? moscowParts(now).date
  const org = await loadOrg(conn)
  if (!org.has(userId) || !canSeePulse(org, viewer, userId)) return null
  const { from, to } = pulseBounds(period, day)
  const [person] = await figuresFor(conn, [userId], period, day, now)
  return { period, from, to, person: person! }
}

export async function loadPulseForPeriod(conn: Conn, viewer: Actor, selection: PeriodSelection, now: Date): Promise<PulseRangeDto> {
  const value = PeriodSelection.parse(selection)
  const org = await loadOrg(conn)
  const active = await conn.select({ id: users.id }).from(users).where(isNull(users.disabledAt))
  const visible = active.map((row) => row.id).filter((id) => canSeePulse(org, viewer, id))
  return calculatePulseForPeriod({ ...await factsFor(conn), selection: value, now, userIds: visible })
}

export async function loadPersonPulseForPeriod(conn: Conn, viewer: Actor, userId: string, selection: PeriodSelection, now: Date): Promise<PulsePersonRangeDto | null> {
  const value = PeriodSelection.parse(selection)
  const org = await loadOrg(conn)
  if (!org.has(userId) || !canSeePulse(org, viewer, userId)) return null
  const { people, ...bounds } = calculatePulseForPeriod({ ...await factsFor(conn), selection: value, now, userIds: [userId] })
  return { ...bounds, person: people[0]! }
}

export async function loadPulseForQuery(conn: Conn, viewer: Actor, query: AnalyticsQuery, now: Date): Promise<PulseDto | PulseRangeDto> {
  const value = AnalyticsQuery.parse(query)
  if (value.period === 'week' || value.period === 'month') return loadPulse(conn, viewer, value.period, value.at, now)
  return loadPulseForPeriod(conn, viewer, value.period === 'all' ? { kind: 'all' } : { kind: 'range', from: value.from!, to: value.to! }, now)
}

export async function loadPersonPulseForQuery(conn: Conn, viewer: Actor, userId: string, query: AnalyticsQuery, now: Date): Promise<PulsePersonDto | PulsePersonRangeDto | null> {
  const value = AnalyticsQuery.parse(query)
  if (value.period === 'week' || value.period === 'month') return loadPersonPulse(conn, viewer, userId, value.period, value.at, now)
  return loadPersonPulseForPeriod(conn, viewer, userId, value.period === 'all' ? { kind: 'all' } : { kind: 'range', from: value.from!, to: value.to! }, now)
}
