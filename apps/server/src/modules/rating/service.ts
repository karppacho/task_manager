import { AnalyticsQuery, PeriodSelection, moscowParts, selectionBounds, type RatingDto, type RatingPeriod, type RatingRangeDto } from '@task-manager/shared/model'
import { sql } from 'drizzle-orm'
import { dueChangeRequests, taskAdditionalResponsibles, taskEvents, tasks, users } from '../../db/schema'
import { loadOrg } from '../org/org'
import { toHhmm } from '../tasks/mapping'
import type { Conn } from '../tasks/repository'
import { ratingWithBounds, monthBounds, rankRating, ratingEventAssignments, weekBounds, type RatingTask, type RatingDueRequest, type RatingEvent } from './calc'


/** The rating for the week (Mon–Fri) or month containing `at` (default: today, Moscow). */
async function ratingFor<P extends RatingPeriod | 'range' | 'all'>(conn: Conn, period: P, at: string | undefined, now: Date, selection?: PeriodSelection, audience?: ReadonlySet<string>): Promise<Omit<RatingDto, 'period'> & { period: P }> {
  const day = at ?? moscowParts(now).date
  let bounds = period === 'week' ? weekBounds(day) : { ...monthBounds(day), end: monthBounds(day).to }

  type RawTask = Omit<RatingTask, 'completedAt' | 'lastSubmittedAt' | 'seenAt' | 'startedAt' | 'declinedAt'> & { completedAt: string | null; lastSubmittedAt: string | null; seenAt: string | null; startedAt: string | null; declinedAt: string | null; createdAt: string }
  type RawRequest = Omit<RatingDueRequest, 'createdAt' | 'decidedAt'> & { createdAt: string; decidedAt: string | null }
  type RawEvent = Omit<RatingEvent, 'at'> & { at: string }
  const snapshot = await conn.execute<{ tasks: RawTask[]; requests: RawRequest[]; events: RawEvent[]; people: { id: string; firstName: string; lastName: string }[] }>(sql`SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',t.id,'authorId',t.author_id,'responsibleId',t.responsible_id,'status',t.status,'cancelled',t.cancelled,
      'responsibleIds',jsonb_build_array(t.responsible_id) || coalesce((select jsonb_agg(a.user_id) from ${taskAdditionalResponsibles} a where a.task_id=t.id),'[]'::jsonb),
      'createdAt',t.created_at,'dueDate',t.due_date,'dueTime',t.due_time,'completedAt',t.completed_at,'lastSubmittedAt',t.last_submitted_at,'seenAt',t.seen_at,'startedAt',t.started_at,'declinedAt',t.declined_at)) FROM ${tasks} t),'[]'::jsonb) AS tasks,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id,'taskId',r.task_id,'requestedBy',r.requested_by,'state',r.state,'createdAt',r.created_at,'decidedAt',r.decided_at))
      FROM ${dueChangeRequests} r WHERE r.state='approved'),'[]'::jsonb) AS requests,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',e.id,'taskId',e.task_id,'type',e.type,'payload',e.payload,'at',e.at))
      FROM ${taskEvents} e WHERE e.type IN ('task_created','task_updated','task_overdue','task_reopened','due_changed','task_submitted','task_returned','task_completed','task_cancelled')),'[]'::jsonb) AS events,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.id,'firstName',p.first_name,'lastName',p.last_name))
      FROM ${users} p WHERE p.disabled_at IS NULL),'[]'::jsonb) AS people`)
  const raw = snapshot.rows[0]!
  if (selection) {
    const assignedHere = (ids?: string[]) => ids?.some(id => audience?.has(id))
    const related = new Set(raw.tasks.filter(task => !audience || audience.has(task.responsibleId) || assignedHere(task.responsibleIds)).map(task => task.id))
    for (const event of raw.events) {
      const { assigned, before, after } = ratingEventAssignments(event.payload)
      if (assignedHere(assigned) || assignedHere(before) || assignedHere(after)) related.add(event.taskId)
    }
    const datesOfTasks = raw.tasks.filter(task => related.has(task.id)).flatMap(task => [task.createdAt, task.dueDate, task.completedAt, task.lastSubmittedAt, task.seenAt, task.startedAt, task.declinedAt])
    const datesOfEvents = raw.events.filter(event => related.has(event.taskId)).map(event => event.at)
    const datesOfRequests = raw.requests.filter(request => !audience || audience.has(request.requestedBy)).flatMap(request => [request.createdAt, request.decidedAt])
    const days = [...datesOfTasks, ...datesOfEvents, ...datesOfRequests]
      .filter((value): value is string => !!value).map((value) => moscowParts(new Date(value)).date)
    const range = selectionBounds(selection, now, days)
    bounds = { ...range, end: range.to }
  }
  const date = (value: string | null) => value === null ? null : new Date(value)
  const taskRows = raw.tasks.map((row) => ({ ...row, dueTime: toHhmm(row.dueTime), completedAt: date(row.completedAt), lastSubmittedAt: date(row.lastSubmittedAt), seenAt: date(row.seenAt), startedAt: date(row.startedAt), declinedAt: date(row.declinedAt) }))
  const requestRows = raw.requests.map((row) => ({ ...row, createdAt: new Date(row.createdAt), decidedAt: date(row.decidedAt) }))
  const requestIds = requestRows.map((row) => row.id)
  const eventRows = raw.events.map((row) => ({ ...row, at: new Date(row.at) }))
  const people = audience ? raw.people.filter(person => audience.has(person.id)) : raw.people

  const active = new Set(people.map((p) => p.id))
  const { scores, from } = ratingWithBounds({
    tasks: taskRows,
    events: eventRows.filter((e) => e.type !== 'due_changed' || requestIds.includes(String(e.payload.requestId))),
    dueRequests: requestRows,
    from: bounds.from,
    to: bounds.end,
    now,
  }, selection?.kind === 'all' ? active : undefined)
  for (const id of [...scores.keys()]) if (!active.has(id)) scores.delete(id)
  const { rows, noTasks } = rankRating(scores, people)
  return { period, from, to: bounds.to, rows, noTasks }
}

/** «Имя Фамилия» for a user id, for texts. */
export async function nameMap(conn: Conn): Promise<Map<string, string>> {
  const rows = await conn.select({ id: users.id, firstName: users.firstName, lastName: users.lastName }).from(users)
  return new Map(rows.map((row) => [row.id, `${row.firstName} ${row.lastName}`]))
}

/** Legacy signatures/Friday week metadata are preserved for existing clients and mini-ratings. */
export async function loadRating(conn: Conn, period: RatingPeriod, at: string | undefined, now: Date, audience?: ReadonlySet<string>): Promise<RatingDto> {
  return ratingFor(conn, period, at, now, undefined, audience)
}
export async function loadRatingForPeriod(conn: Conn, selection: PeriodSelection, now: Date, audience?: ReadonlySet<string>): Promise<RatingRangeDto> {
  const value = PeriodSelection.parse(selection)
  return ratingFor(conn, value.kind, undefined, now, value, audience)
}
export async function loadRatingForQuery(conn: Conn, query: AnalyticsQuery, now: Date, viewerId: string): Promise<RatingDto | RatingRangeDto> {
  // The people selected for ranking and the direction boundary come from one snapshot.
  if ('$client' in conn) return conn.transaction(tx => loadRatingForQuery(tx, query, now, viewerId), { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const audience = (await loadOrg(conn)).viewerScopeOf(viewerId)
  const value = AnalyticsQuery.parse(query)
  if (value.period === 'week' || value.period === 'month') return loadRating(conn, value.period, value.at, now, audience)
  return loadRatingForPeriod(conn, value.period === 'all' ? { kind: 'all' } : { kind: 'range', from: value.from!, to: value.to! }, now, audience)
}
