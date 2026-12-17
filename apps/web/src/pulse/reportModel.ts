import { belongsToDivision, isOverdue, responsibleIdsOf, type PeriodSelection, type PulseRangeFigures, type Task, type UserDto } from '@task-manager/shared/model'

export type Report = 'load' | 'results' | 'rating'
export type QuickFilter = 'overloaded' | 'overdue' | 'waiting'
export interface Scope { unit: string; office: string; division: string }
export const noFilters: Scope = { unit: '', office: '', division: '' }

export function inScope(person: UserDto, scope: Scope): boolean {
  return (!scope.unit || scope.unit === person.unitId) && (!scope.office || scope.office === person.officeId) &&
    belongsToDivision(person, scope.division || null)
}

export function matchesQuickFilter(figures: PulseRangeFigures, quick: QuickFilter | null): boolean {
  if (!quick) return true
  return quick === 'overloaded' ? figures.load.level === quick : figures.now[quick] > 0
}

/** Only link tasks already delivered by the authorised workspace. Aggregate counts may include other tasks. */
export function visibleOverdue(tasks: readonly Task[], id: string, now: Date): Task[] {
  return tasks.filter(task => !task.cancelled && !task.declinedAt && (task.status === 'new' || task.status === 'in_progress') &&
    responsibleIdsOf(task).includes(id) && isOverdue(task, now))
}

type Range = Extract<PeriodSelection, { kind: 'range' }>
const dayMs = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10)
export function previousPeriod(selection: PeriodSelection): Range | null {
  if (selection.kind === 'all') return null
  const start = Date.parse(selection.from)
  const length = Date.parse(selection.to) - start + dayMs
  if (!Number.isFinite(length) || length <= 0 || start - length < Date.UTC(1900, 0, 1)) return null
  return { kind: 'range', from: iso(start - length), to: iso(start - dayMs) }
}

export function isLastMonthWindow(selection: PeriodSelection, today: string): boolean {
  return selection.kind === 'range' && selection.to === today && selection.from === iso(Date.parse(today) - 29 * dayMs)
}
