import {
  isWorkday,
  lastWorkdayOfWeek,
  monthBounds,
  moscowParts,
  outsideReview,
  reviewCalculation,
  RATING_ACCEPT_WORKDAYS,
  RATING_EARLY_WORKDAYS,
  RATING_FREE_DUE_MOVE_WORKDAYS,
  RATING_POINTS,
  type Org,
  weekBounds,
  workdaysBefore,
  workdaysBetween,
} from '@task-manager/shared/model'
import { overdueAt } from '../notifications/deadline'

// The rating calculation (rules in packages/shared/src/model/rating.ts).
// Pure: the service loads rows, this turns them into points per person for a period.

export interface RatingTask {
  id: string
  authorId: string
  responsibleId: string
  responsibleIds?: string[]
  status: 'new' | 'in_progress' | 'review' | 'done'
  cancelled: boolean
  dueDate: string
  dueTime: string | null
  completedAt: Date | null
  lastSubmittedAt?: Date | null
  seenAt: Date | null
  startedAt: Date | null
  declinedAt: Date | null
}

/** Full calculation history, including submission IDs and decisions (never the card's limited history). */
export interface RatingEvent {
  id?: string
  taskId: string
  type: string
  payload: Record<string, unknown>
  at: Date
}

export interface RatingDueRequest {
  id: string
  taskId: string
  requestedBy: string
  state: 'pending' | 'approved' | 'rejected'
  createdAt: Date
  decidedAt: Date | null
}

export interface RatingInput {
  tasks: RatingTask[]
  events: RatingEvent[]
  dueRequests: RatingDueRequest[]
  /** Period bounds, Moscow dates, inclusive. */
  from: string
  to: string
  now: Date
}

export interface RatingScore {
  points: number
  done: number
  doneOnTime: number
}

const DAY_MS = 86_400_000
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
const dateOf = (at: Date) => moscowParts(at).date

/** The first working day on or after `iso`. */
function rollToWorkday(iso: string): string {
  let day = iso
  while (!isWorkday(day)) day = addDays(day, 1)
  return day
}

// The periods live in shared since the pulse counts over the same weeks; re-exported for the rating module.
export { lastWorkdayOfWeek, monthBounds, weekBounds, workdaysBetween }

interface Accrual {
  userId: string
  date: string
  points: number
  /** Set on a completion: counted in «done» and, when onTime, in «done on time». */
  done?: { onTime: boolean }
}

function assignmentIds(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value) || !value.length || !value.every(id => typeof id === 'string')) return undefined
  return [...new Set<string>(value)]
}

/** Before multiple responsibles, assignment events stored a single ID instead of an array. */
export function ratingEventAssignments(payload: Record<string, unknown>) {
  const changes = payload.changes as Record<string, { from?: unknown; to?: unknown }> | undefined
  const change = changes?.responsibleIds ?? changes?.responsibleId
  return {
    assigned: assignmentIds(payload.responsibleIds ?? payload.responsibleId),
    before: assignmentIds(change?.from),
    after: assignmentIds(change?.to),
  }
}

/** Snapshot on submission. Moving an employee later must never transfer a past award. */
export function ratingManagerIds(org: Org, authorId: string, responsibleIds: readonly string[]): string[] {
  const managers = new Set<string>()
  for (const id of responsibleIds) {
    const manager = org.managerOf(id)
    if (manager && org.isActive(manager) && (authorId === id || authorId === manager)) managers.add(manager)
  }
  return [...managers]
}

function taskAssignments(task: RatingTask, events: RatingEvent[]) {
  const changes = events.flatMap(event => {
    if (event.type !== 'task_created' && event.type !== 'task_updated') return []
    const { assigned, before, after } = ratingEventAssignments(event.payload)
    const ids = event.type === 'task_created' ? assigned : after
    return ids ? [{ at: event.at.getTime(), before, ids }] : []
  })
  // If creation predates snapshots, the first reassignment records who held the task before it.
  const initial = changes[0]?.before ?? changes[0]?.ids ?? assignmentIds(task.responsibleIds) ?? [task.responsibleId]
  const isAuthor = (id: string) => id === task.authorId
  return {
    onlyAuthor: initial.every(isAuthor) && changes.every(change => change.ids.every(isAuthor)),
    at(instant: number) {
      let ids = initial
      for (const change of changes) {
        if (change.at > instant) break
        ids = change.ids
      }
      return ids
    },
  }
}

/** All point-giving events of one task, regardless of period. */
function accrualsFor(task: RatingTask, input: RatingInput, today: string): Accrual[] {
  const result: Accrual[] = []
  const declined = task.declinedAt !== null
  const finished = task.status === 'done' && task.completedAt !== null
  const cancelled = finished && task.cancelled
  const review = reviewCalculation(input.events.filter((event) => event.taskId === task.id))
  const assignments = taskAssignments(task, review.events)
  const primaryAt = (at: Date) => assignments.at(at.getTime())[0] ?? task.responsibleId
  const hasSubmissions = review.events.some((event) => event.type === 'task_submitted')
  const lastLifecycleEvent = review.lifecycleEvents.at(-1)
  // Only a standing, ID-bound completion proves which submission was accepted. Legacy keeps the task's
  // own timestamp; lastSubmittedAt may belong to an earlier returned/cancelled cycle and is not a fallback.
  const submissionAt = lastLifecycleEvent?.type === 'task_completed' && typeof lastLifecycleEvent.payload.submissionEventId === 'string'
    ? review.completionAt(lastLifecycleEvent) : null
  const completedAt = finished && !cancelled && submissionAt !== null ? new Date(submissionAt) : task.completedAt
  const completedOn = finished ? dateOf(completedAt!) : null
  const deadline = overdueAt(task)

  // Done: only the standing completion counts (a task that was reopened is open again).
  if (finished && !cancelled) {
    const submission = submissionAt === null ? undefined
      : review.events.find(event => event.id === lastLifecycleEvent?.payload.submissionEventId)
    const { dueDate, dueTime, ratingManagerIds: managers } = submission?.payload ?? {}
    const agreed = typeof dueDate === 'string' && (typeof dueTime === 'string' || dueTime === null)
      ? { dueDate, dueTime } : task
    const onTime = completedAt! <= overdueAt(agreed)
    let standardPoints: number = onTime ? RATING_POINTS.doneOnTime : RATING_POINTS.doneLate
    if (onTime && completedOn! <= workdaysBefore(agreed.dueDate, RATING_EARLY_WORKDAYS)) standardPoints += RATING_POINTS.doneEarlyBonus
    const assigned = assignmentIds(lastLifecycleEvent?.payload.responsibleIds) ?? assignments.at(task.completedAt!.getTime())
    for (const id of assigned) {
      const points = id === task.authorId ? RATING_POINTS.doneSelfAssigned : standardPoints
      result.push({ userId: id, date: completedOn!, points, done: { onTime } })
    }
    // Only the accepted attempt can earn a manager credit. Older submissions don't establish
    // who the manager was. The credit does not count as a task completed by the manager.
    if (onTime) {
      for (const managerId of assignmentIds(managers) ?? []) {
        result.push({ userId: managerId, date: completedOn!, points: RATING_POINTS.managerOnTime })
      }
    }
  }

  // Exempt days must not use up the task's overdue cap for a later responsible.
  let overdueTotal = 0
  const chargeOverdue = (date: string, amount: number, instant: number) => {
    const recipients = assignments.at(instant).filter(id => id !== task.authorId)
    if (!recipients.length) return
    const points = Math.max(amount, RATING_POINTS.overdueCap - overdueTotal)
    overdueTotal += points
    for (const id of recipients) result.push({ userId: id, date, points })
  }
  const canChargeOverdue = !declined && !assignments.onlyAuthor
  if (canChargeOverdue && hasSubmissions) {
    // Preserve the nominal deadline. Only actively overdue time may earn a penalty; review never erases it.
    const end = finished ? completedAt!.getTime() : input.now.getTime()
    const active = outsideReview(deadline.getTime(), Math.min(end, input.now.getTime()), [...review.intervals, ...review.closedIntervals])
    const firstActive = active[0]
    if (firstActive) {
      const first = rollToWorkday(dateOf(new Date(firstActive.from)))
      if (first <= today) {
        chargeOverdue(first, RATING_POINTS.overdue, firstActive.from)
        const last = completedOn !== null ? addDays(completedOn, -1) : today
        for (let day = addDays(first, 1); day <= last && overdueTotal > RATING_POINTS.overdueCap; day = addDays(day, 1)) {
          const boundary = Date.parse(`${addDays(day, 1)}T00:00:00+03:00`)
          // Today accrues so far; a past day accrues only if work was still overdue at its end.
          const instant = Math.min(boundary, input.now.getTime())
          if (isWorkday(day) && active.some((part) => part.from < instant && part.to >= instant)) chargeOverdue(day, RATING_POINTS.overduePerWorkday, instant - 1)
        }
      }
    }
  } else if (canChargeOverdue && !hasSubmissions && (!finished || task.completedAt! > deadline)) {
    let first = rollToWorkday(dateOf(deadline))
    if (completedOn !== null && first > completedOn) first = completedOn
    // Days when the task was still open at the end of the day; a day it was closed on does not count.
    const last = completedOn !== null ? addDays(completedOn, -1) : today
    // Not before the deadline itself: a task due at 18:00 is not overdue at the 16:00 top five.
    if (first <= today && deadline < input.now) {
      chargeOverdue(first, RATING_POINTS.overdue, deadline.getTime())
      for (let day = addDays(first, 1); day <= last && overdueTotal > RATING_POINTS.overdueCap; day = addDays(day, 1)) {
        if (isWorkday(day)) chargeOverdue(day, RATING_POINTS.overduePerWorkday, Math.min(input.now.getTime(), Date.parse(`${addDays(day, 1)}T00:00:00+03:00`) - 1))
      }
    }
  }

  // Taken into work late.
  if (!declined && task.seenAt && task.startedAt && workdaysBetween(dateOf(task.seenAt), dateOf(task.startedAt)) > RATING_ACCEPT_WORKDAYS) {
    result.push({ userId: primaryAt(task.startedAt), date: dateOf(task.startedAt), points: RATING_POINTS.lateAccept })
  }

  for (const event of review.events) {
    if (review.returns.includes(event)) {
      const assigned = assignmentIds(event.payload.responsibleIds) ?? assignments.at(event.at.getTime())
      for (const id of assigned) result.push({ userId: id, date: dateOf(event.at), points: RATING_POINTS.reopened })
    } else if (event.type === 'task_reopened') {
      result.push({ userId: primaryAt(event.at), date: dateOf(event.at), points: RATING_POINTS.reopened })
    }
  }
  return result
}

function dueMoveAccruals(input: RatingInput): Accrual[] {
  const result: Accrual[] = []
  for (const request of input.dueRequests) {
    if (request.state !== 'approved' || request.decidedAt === null) continue
    const change = input.events.find((e) => e.type === 'due_changed' && e.payload.requestId === request.id)
    const from = change?.payload.from as { dueDate?: string } | undefined
    const free = from?.dueDate !== undefined && dateOf(request.createdAt) <= workdaysBefore(from.dueDate, RATING_FREE_DUE_MOVE_WORKDAYS)
    result.push({
      userId: request.requestedBy,
      date: dateOf(request.decidedAt),
      points: free ? RATING_POINTS.dueMovedEarly : RATING_POINTS.dueMoved,
    })
  }
  return result
}

/** Points per person for the period; people without a single rated event in it are absent. */
export function calculateRating(input: RatingInput): Map<string, RatingScore> {
  return ratingWithBounds(input).scores
}

/** All-time history can start with a bonus from an employee now outside the viewer's branch. */
export function ratingWithBounds(input: RatingInput, allTimeAudience?: ReadonlySet<string>) {
  const today = dateOf(input.now)
  const accruals = [...input.tasks.flatMap((task) => accrualsFor(task, input, today)), ...dueMoveAccruals(input)]
  const scores = new Map<string, RatingScore>()
  let from = input.from
  for (const accrual of accruals) {
    if (accrual.date > input.to) continue
    if (accrual.date < input.from) {
      if (!allTimeAudience?.has(accrual.userId)) continue
      if (accrual.date < from) from = accrual.date
    }
    const score = scores.get(accrual.userId) ?? { points: 0, done: 0, doneOnTime: 0 }
    score.points += accrual.points
    if (accrual.done) {
      score.done += 1
      if (accrual.done.onTime) score.doneOnTime += 1
    }
    scores.set(accrual.userId, score)
  }
  return { scores, from }
}

export interface RatedPerson {
  id: string
  lastName: string
}

/** Sorts by points, then tasks on time, then last name; places 1..n. */
export function rankRating<T extends RatedPerson>(scores: Map<string, RatingScore>, people: T[]) {
  const rows = people
    .filter((person) => scores.has(person.id))
    .map((person) => ({ person, ...scores.get(person.id)! }))
    .sort((a, b) => b.points - a.points || b.doneOnTime - a.doneOnTime || a.person.lastName.localeCompare(b.person.lastName, 'ru'))
  return {
    rows: rows.map((row, i) => ({ userId: row.person.id, place: i + 1, points: row.points, done: row.done, doneOnTime: row.doneOnTime })),
    noTasks: people.filter((person) => !scores.has(person.id)).map((person) => person.id),
  }
}
