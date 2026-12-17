import {
  EFFICIENCY_DAYS,
  isOverdue,
  moscowParts,
  overdueAt,
  reviewCalculation,
  type EmployeeEfficiency,
  type EmployeeEfficiencyDto,
  type ReviewCalculationEvent,
  type Task,
} from '@task-manager/shared/model'
import { ratingEventAssignments } from '../rating/calc'

type DueSpot = Pick<Task, 'dueDate' | 'dueTime'>

export type EfficiencyTask = Pick<Task, 'id' | 'status' | 'authorId' | 'responsibleIds' | 'cancelled'> & DueSpot & {
  declinedAt: Date | null
}

export interface EfficiencyEvent extends ReviewCalculationEvent {
  id: string
  at: Date
}

export function efficiencyBounds(now: Date) {
  const to = moscowParts(now).date
  const start = new Date(`${to}T00:00:00+03:00`)
  start.setUTCDate(start.getUTCDate() - (EFFICIENCY_DAYS - 1))
  return { from: moscowParts(start).date, to, start }
}

function asDue(value: unknown): DueSpot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { dueDate, dueTime } = value as Record<string, unknown>
  if (typeof dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return undefined
  if (dueTime != null && (typeof dueTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dueTime))) return undefined
  return { dueDate, dueTime: dueTime ?? null }
}

function dueAtSubmission(task: EfficiencyTask, submission: EfficiencyEvent, before: EfficiencyEvent[], after: EfficiencyEvent[]) {
  const snapshot = asDue(submission.payload)
  if (snapshot) return snapshot

  // Old submissions did not snapshot their deadline. Undo subsequent approved moves, never requests.
  const nextMove = after.find(event => event.type === 'due_changed')
  if (nextMove) {
    const oldDue = asDue(nextMove.payload.from)
    if (oldDue) return oldDue
  }
  const previous = before.filter(event => event.type === 'due_changed' || event.type === 'task_created').at(-1)
  if (previous) return asDue(previous.type === 'due_changed' ? previous.payload.to : previous.payload)
  return nextMove ? undefined : asDue(task)
}

function assigneesAtSubmission(submission: EfficiencyEvent, before: EfficiencyEvent[], after: EfficiencyEvent[]) {
  const snapshot = ratingEventAssignments(submission.payload).assigned
  if (snapshot) return snapshot

  for (const event of [...before].reverse()) {
    const assignment = ratingEventAssignments(event.payload)
    if (event.type === 'task_updated' && assignment.after) return assignment.after
    if (event.type === 'task_created' && assignment.assigned) return assignment.assigned
  }
  // A legacy reassignment can be the earliest proof of who previously held the task.
  for (const event of after) {
    if (event.type !== 'task_updated') continue
    const assignment = ratingEventAssignments(event.payload)
    if (assignment.after) return assignment.before
  }
  return undefined
}

function acceptedResult(task: EfficiencyTask, history: EfficiencyEvent[], start: Date, now: Date) {
  const review = reviewCalculation(history)
  const lifecycle = new Set(review.lifecycleEvents)
  const known = new Set(review.events)
  // Keep the database order when two events have the same JS millisecond. Review linking has its
  // own ordering for timestamp ties; that ordering is not the task's assignment/decision history.
  const events = history.filter(event => known.has(event))
  const decision = events.filter(event => lifecycle.has(event)).at(-1)
  if (decision?.type !== 'task_completed' || typeof decision.payload.submissionEventId !== 'string') return undefined
  const index = events.findIndex(event => event.id === decision.payload.submissionEventId && event.type === 'task_submitted')
  const submission = events[index]
  if (!submission || submission.payload.reviewRequired !== true || submission.at < start || submission.at > now) return undefined

  const before = events.slice(0, index)
  const after = events.slice(index + 1)
  // A legacy completion/return is not evidence that we have the first submission on record.
  if (before.some(event => (event.type === 'task_completed' || event.type === 'task_returned')
    && typeof event.payload.submissionEventId !== 'string')) return undefined
  const ids = assigneesAtSubmission(submission, before, after)
  const due = dueAtSubmission(task, submission, before, after)
  if (!ids || !due) return undefined
  const priorAssignees = new Set<string>()
  for (const [i, attempt] of before.entries()) {
    if (attempt.type !== 'task_submitted') continue
    // A previous attempt by a different team is not a return for a newly assigned employee.
    const previous = assigneesAtSubmission(attempt, events.slice(0, i), events.slice(i + 1))
    if (!previous) return undefined
    for (const id of previous) priorAssignees.add(id)
  }
  // Completed work follows Pulse's submission deadline. The live overdue count follows the board.
  return { ids, late: submission.at > overdueAt(due), priorAssignees }
}

export function calculateEfficiency(
  tasks: readonly EfficiencyTask[],
  events: readonly EfficiencyEvent[],
  visibleIds: readonly string[],
  now: Date,
): EmployeeEfficiencyDto {
  const { from, to, start } = efficiencyBounds(now)
  const people = new Map(visibleIds.map(userId => [userId, {
    userId, percent: null, accepted: 0, firstOnTime: 0, reworkedOnTime: 0, late: 0, overdue: 0,
  } satisfies EmployeeEfficiency] as [string, EmployeeEfficiency]))
  const byTask = new Map<string, EfficiencyEvent[]>()
  for (const event of events) {
    if (event.at > now) continue
    const history = byTask.get(event.taskId) ?? []
    history.push(event)
    byTask.set(event.taskId, history)
  }

  for (const task of tasks) {
    if (task.cancelled) continue
    if (task.status !== 'done') {
      if (task.declinedAt || !isOverdue(task, now)) continue
      for (const id of new Set(task.responsibleIds)) {
        const person = people.get(id)
        if (person && id !== task.authorId) person.overdue++
      }
      continue
    }
    const history = byTask.get(task.id) ?? []
    const result = acceptedResult(task, history, start, now)
    if (!result) continue
    for (const id of result.ids) {
      const person = people.get(id)
      if (!person || id === task.authorId) continue
      if (result.late) person.late++
      else if (result.priorAssignees.has(id)) person.reworkedOnTime++
      else person.firstOnTime++
      person.accepted++
    }
  }
  for (const person of people.values()) {
    if (person.accepted) person.percent = Math.round(person.firstOnTime * 100 / person.accepted)
  }
  return { from, to, people: [...people.values()] }
}
