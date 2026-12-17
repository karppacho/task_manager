import { z } from 'zod'
import { isOverdue, moscowParts, overdueAt } from './dates'
import { monthBounds, weekBounds } from './periods'
import { selectionBounds, type PeriodSelection } from './period-selection'
import { outsideReview, reviewCalculation, uniqueCalculationEvents } from './review-calculation'
import { responsibleIdsOf, type Task } from './types'
import { busyCounts } from './workload'
import { isWorkday } from './workdays'

// Pulse and workload: the figures per person, the pure calculatePulse and their DTOs; who sees whose
// pulse is canSeePulse (org-tree.ts). Everything is counted from the task rows and the task history (task_events).

/** The pulse is counted for a working week (Mon–Fri, weekend events go to the week before) or a month. */
export const PULSE_PERIODS = ['week', 'month'] as const
export type PulsePeriod = (typeof PULSE_PERIODS)[number]

export const PulseQuery = z.object({
  period: z.enum(PULSE_PERIODS).default('week'),
  at: z.iso.date().optional(),
})
export type PulseQuery = z.infer<typeof PulseQuery>

/** Weeks in the dynamics chart, the one holding `at` included. */
export const PULSE_WEEKS = 8

// Workload scale (PM 29.10): a task weighs 1; 2 when it is due today or overdue; 3 when it is «Горит».
export const LOAD_WEIGHT = { normal: 1, urgent: 2, hot: 3 } as const
/** Up to this sum a person is free, up to LOAD_BUSY_MAX busy, above overloaded. */
export const LOAD_FREE_MAX = 5
export const LOAD_BUSY_MAX = 12
export const LOAD_LEVELS = ['free', 'busy', 'overloaded'] as const
export type LoadLevel = (typeof LOAD_LEVELS)[number]
export const LOAD_LEVEL_LABELS: Record<LoadLevel, string> = { free: 'Свободен', busy: 'Загружен', overloaded: 'Перегружен' }

/** The task fields the pulse reads (ISO strings, as in Task). */
export type PulseTask = Pick<
  Task,
  'id' | 'responsibleId' | 'responsibleIds' | 'status' | 'priority' | 'dueDate' | 'dueTime' | 'declinedAt' | 'createdAt'
>

/**
 * Task history rows the pulse reads: task_created, task_updated (changes.responsibleId), task_started,
 * task_declined, task_submitted, task_returned, task_completed, task_cancelled, task_reopened, due_changed.
 */
export interface PulseEvent {
  id?: string
  taskId: string
  actorId: string | null
  type: string
  payload: Record<string, unknown>
  /** ISO timestamp. */
  at: string
}

export interface PulseInput {
  tasks: readonly PulseTask[]
  events: readonly PulseEvent[]
  period: PulsePeriod
  /** Any Moscow date of the period (YYYY-MM-DD). */
  at: string
  now: Date
  /** Whose pulse to return; everyone in the tasks and events when omitted. */
  userIds?: readonly string[]
}

export interface PulseWeek {
  /** Monday, YYYY-MM-DD. */
  from: string
  done: number
  doneOnTime: number
  /** Working minutes; null when nobody reacted that week. */
  avgReactionMinutes: number | null
}

export interface PulseFigures {
  userId: string
  /** Right now, whatever the period. */
  now: {
    inWork: number
    /** Status «new» and not declined. */
    waiting: number
    /** The board's rule (isOverdue). */
    overdue: number
  }
  /** Over the period. */
  period: {
    done: number
    /** Of those, done by overdueAt (the rating's rule). */
    doneOnTime: number
    /** Calendar minutes to the accepted submission, excluding review; legacy completion event time without submission history. */
    avgCompletionMinutes: number | null
    /** From getting the task to the first move on it, working minutes (non-working days dropped); null without any. */
    avgReactionMinutes: number | null
    reactions: number
    reopened: number
    dueMoved: number
  }
  load: { score: number; level: LoadLevel; open: number }
  /** The last PULSE_WEEKS weeks, oldest first. */
  weeks: PulseWeek[]
  /** The last LAST_DAYS days by Moscow time, today included, whatever the period: «в срок за 30 дней» (the employee page). */
  last30: { done: number; doneOnTime: number }
}

/** The span of `last30`. */
export const LAST_DAYS = 30

export interface PulseDto {
  period: PulsePeriod
  /** The period's days: Mon–Fri of the week, or the whole month. */
  from: string
  to: string
  people: PulseFigures[]
}

export interface PulsePersonDto {
  period: PulsePeriod
  from: string
  to: string
  person: PulseFigures
}

export interface PulseRangeFigures extends Omit<PulseFigures, 'now'> {
  now: PulseFigures['now'] & { review: number }
}
export interface PulseRangeDto extends Omit<PulseDto, 'period' | 'people'> {
  period: 'range' | 'all'
  people: PulseRangeFigures[]
}
export interface PulsePersonRangeDto extends Omit<PulsePersonDto, 'period' | 'person'> {
  period: 'range' | 'all'
  person: PulseRangeFigures
}

export function loadLevel(score: number): LoadLevel {
  return score <= LOAD_FREE_MAX ? 'free' : score <= LOAD_BUSY_MAX ? 'busy' : 'overloaded'
}

/** What an open task adds to the workload. */
export function taskWeight(task: Pick<Task, 'priority' | 'status' | 'dueDate' | 'dueTime'>, now: Date): number {
  if (task.priority === 'hot') return LOAD_WEIGHT.hot
  return task.dueDate === moscowParts(now).date || isOverdue(task, now) ? LOAD_WEIGHT.urgent : LOAD_WEIGHT.normal
}

/** The days a period spans: its figures include weekend events, so `end` closes the week on Sunday. */
export function pulseBounds(period: PulsePeriod, at: string): { from: string; to: string; end: string } {
  if (period === 'week') return weekBounds(at)
  const { from, to } = monthBounds(at)
  return { from, to, end: to }
}

const DAY_MS = 86_400_000
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
const dateOf = (iso: string) => moscowParts(new Date(iso)).date
const startOfDay = (date: string) => Date.parse(`${date}T00:00:00+03:00`)

/** Milliseconds between two instants, counting only the Moscow working days (isWorkday); the rest drop out whole. */
export function workingMs(fromIso: string, toIso: string): number {
  const from = Date.parse(fromIso)
  const to = Date.parse(toIso)
  if (!(to > from)) return 0
  let total = 0
  for (let day = dateOf(fromIso); day <= dateOf(toIso); day = addDays(day, 1)) {
    if (!isWorkday(day)) continue
    const start = Math.max(from, startOfDay(day))
    const end = Math.min(to, startOfDay(addDays(day, 1)))
    if (end > start) total += end - start
  }
  return total
}

interface Segment {
  userId: string
  /** ISO: the task was created for the person or handed to them. */
  from: string
  /** ISO of the next hand-over; null while the person still has it. */
  until: string | null
}

interface DueSpot {
  dueDate: string
  dueTime: string | null
}

/** Moments that count, already tied to a person and a Moscow date. */
interface Facts {
  completions: { userId: string; date: string; onTime: boolean; ms: number }[]
  reactions: { userId: string; date: string; ms: number }[]
  reopens: { userId: string; date: string }[]
  dueMoves: { userId: string; date: string }[]
}

const asSpot = (value: unknown): DueSpot | null => {
  if (typeof value !== 'object' || value === null) return null
  const { dueDate, dueTime } = value as Record<string, unknown>
  return typeof dueDate === 'string' ? { dueDate, dueTime: typeof dueTime === 'string' ? dueTime : null } : null
}

/** Who held the task when, from its creation and the responsible changes in the history. */
function segmentsOf(task: PulseTask, events: readonly PulseEvent[]): Segment[] {
  const created = events.find((e) => e.type === 'task_created')
  const handovers = events.flatMap((e) => {
    if (e.type !== 'task_updated') return []
    const change = (e.payload.changes as Record<string, { from?: unknown; to?: unknown }> | undefined)?.responsibleId
    return typeof change?.to === 'string' ? [{ at: e.at, from: change.from, to: change.to }] : []
  })
  // A history without task_created (old rows): the first hand-over's «from», else the current responsible.
  const first =
    (typeof created?.payload.responsibleId === 'string' ? created.payload.responsibleId : null) ??
    (typeof handovers[0]?.from === 'string' ? handovers[0].from : null) ??
    task.responsibleId
  const segments: Segment[] = [{ userId: first, from: created?.at ?? task.createdAt, until: null }]
  for (const handover of handovers) {
    segments[segments.length - 1]!.until = handover.at
    segments.push({ userId: handover.to, from: handover.at, until: null })
  }
  return segments
}

function factsOf(tasks: readonly PulseTask[], events: readonly PulseEvent[]): Facts {
  const facts: Facts = { completions: [], reactions: [], reopens: [], dueMoves: [] }
  const byTask = new Map<string, PulseEvent[]>()
  for (const event of uniqueCalculationEvents(events)) {
    byTask.set(event.taskId, [...(byTask.get(event.taskId) ?? []), event])
  }
  for (const task of tasks) {
    const history = byTask.get(task.id) ?? []
    const review = reviewCalculation(history)
    const segments = segmentsOf(task, history)
    // The segment holding a moment: the last one that began by then.
    const segmentAt = (at: string): Segment => {
      let found = segments[0]!
      for (const segment of segments) if (Date.parse(segment.from) <= Date.parse(at)) found = segment
      return found
    }
    // The deadline the task had at a moment: the «from» of the next move, or the current one.
    const dueAt = (at: string): DueSpot => {
      const next = history.find((e) => e.type === 'due_changed' && Date.parse(e.at) > Date.parse(at))
      return asSpot(next?.payload.from) ?? { dueDate: task.dueDate, dueTime: task.dueTime }
    }

    for (const event of history) {
      const segment = segmentAt(event.at)
      const date = dateOf(event.at)
      if (event.type === 'task_completed') {
        const completedAt = review.completionAt(event)
        if (completedAt === null) continue
        const completedIso = new Date(completedAt).toISOString()
        const completedSegment = segmentAt(completedIso)
        const ms = typeof event.payload.submissionEventId === 'string'
          ? outsideReview(Date.parse(completedSegment.from), completedAt, review.intervals).reduce((sum, part) => sum + part.to - part.from, 0)
          : completedAt - Date.parse(completedSegment.from)
        facts.completions.push({
          userId: completedSegment.userId,
          date: dateOf(completedIso),
          onTime: completedAt <= overdueAt(dueAt(completedIso)).getTime(),
          ms,
        })
      } else if (event.type === 'task_reopened' || review.returns.includes(event)) facts.reopens.push({ userId: segment.userId, date })
      else if (event.type === 'due_changed') facts.dueMoves.push({ userId: segment.userId, date })
    }

    // The reaction: from the hand-over to the first start, decline, completion or cancellation by that person.
    for (const segment of segments) {
      const moved = history.find(
        (e) =>
          ['task_started', 'task_declined', 'task_submitted', 'task_completed', 'task_cancelled'].includes(e.type) &&
          e.actorId === segment.userId &&
          Date.parse(e.at) >= Date.parse(segment.from) &&
          (segment.until === null || Date.parse(e.at) < Date.parse(segment.until)),
      )
      if (moved) facts.reactions.push({ userId: segment.userId, date: dateOf(moved.at), ms: workingMs(segment.from, moved.at) })
    }
  }
  return facts
}

/** Mean of milliseconds as whole minutes. */
const averageMinutes = (values: number[]): number | null =>
  values.length === 0 ? null : Math.round(values.reduce((sum, v) => sum + v, 0) / values.length / 60_000)

/** The pulse of everyone in `userIds` (or in the data) for the week or month containing `at`. */
export function calculatePulse(input: PulseInput): PulseFigures[] {
  return calculateWithBounds(input, pulseBounds(input.period, input.at))
}

/** Same facts, review reconstruction and averages as legacy; the period never changes current load. */
export function calculatePulseForPeriod(input: Omit<PulseInput, 'period' | 'at'> & { selection: PeriodSelection }): PulseRangeDto {
  const users = input.userIds ? new Set(input.userIds) : null
  const related = new Set(input.tasks.filter((task) => !users || responsibleIdsOf(task).some(id => users.has(id))).map((task) => task.id))
  for (const event of input.events) {
    const change = (event.payload.changes as Record<string, { from?: string; to?: string }> | undefined)?.responsibleId
    if (!users || typeof event.payload.responsibleId === 'string' && users.has(event.payload.responsibleId) || change?.from && users.has(change.from) || change?.to && users.has(change.to)) related.add(event.taskId)
  }
  const historyDays = [
    ...input.tasks.filter((task) => related.has(task.id)).map((task) => dateOf(task.createdAt)),
    ...input.events.filter((event) => related.has(event.taskId)).map((event) => dateOf(event.at)),
  ]
  const bounds = selectionBounds(input.selection, input.now, historyDays)
  const figures = calculateWithBounds({ ...input, period: 'week', at: bounds.to }, { ...bounds, end: bounds.to })
  return {
    period: input.selection.kind, ...bounds,
    people: figures.map((person) => ({ ...person, now: { ...person.now, review: input.tasks.filter((task) => task.status === 'review' && responsibleIdsOf(task).includes(person.userId)).length } })),
  }
}

function calculateWithBounds(input: PulseInput, bounds: { from: string; end: string }): PulseFigures[] {
  const { tasks, at, now } = input
  const facts = factsOf(tasks, input.events)
  const open = tasks.filter((task) => task.status !== 'done' && task.status !== 'review')
  const busy = busyCounts(open, now)
  const ids =
    input.userIds ??
    [...new Set([...tasks.flatMap(responsibleIdsOf), ...facts.completions.map((f) => f.userId), ...facts.reactions.map((f) => f.userId)])]

  const inRange = <T extends { userId: string; date: string }>(rows: T[], userId: string, from: string, to: string) =>
    rows.filter((row) => row.userId === userId && row.date >= from && row.date <= to)

  const thisMonday = weekBounds(at).from
  const today = moscowParts(now).date
  const lastFrom = addDays(today, -(LAST_DAYS - 1))
  return ids.map((userId): PulseFigures => {
    // A declined task waits for its author, so it is nobody's load and nobody's waiting (as in busyCounts).
    const mine = open.filter((task) => task.declinedAt === null && responsibleIdsOf(task).includes(userId))
    const score = mine.reduce((sum, task) => sum + taskWeight(task, now), 0)

    const done = inRange(facts.completions, userId, bounds.from, bounds.end)
    const lastDone = inRange(facts.completions, userId, lastFrom, today)
    const reactions = inRange(facts.reactions, userId, bounds.from, bounds.end)
    const weeks = Array.from({ length: PULSE_WEEKS }, (_, i): PulseWeek => {
      const week = weekBounds(addDays(thisMonday, -7 * (PULSE_WEEKS - 1 - i)))
      const weekDone = inRange(facts.completions, userId, week.from, week.end)
      return {
        from: week.from,
        done: weekDone.length,
        doneOnTime: weekDone.filter((f) => f.onTime).length,
        avgReactionMinutes: averageMinutes(inRange(facts.reactions, userId, week.from, week.end).map((f) => f.ms)),
      }
    })

    return {
      userId,
      now: {
        inWork: mine.filter((task) => task.status === 'in_progress').length,
        waiting: mine.filter((task) => task.status === 'new').length,
        overdue: busy.get(userId)?.overdue ?? 0,
      },
      period: {
        done: done.length,
        doneOnTime: done.filter((f) => f.onTime).length,
        avgCompletionMinutes: averageMinutes(done.map((f) => f.ms)),
        avgReactionMinutes: averageMinutes(reactions.map((f) => f.ms)),
        reactions: reactions.length,
        reopened: inRange(facts.reopens, userId, bounds.from, bounds.end).length,
        dueMoved: inRange(facts.dueMoves, userId, bounds.from, bounds.end).length,
      },
      load: { score, level: loadLevel(score), open: mine.length },
      weeks,
      last30: { done: lastDone.length, doneOnTime: lastDone.filter((f) => f.onTime).length },
    }
  })
}
