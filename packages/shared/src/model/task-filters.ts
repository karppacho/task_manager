import { responsibleIdsOf } from './types'
import { moscowParts } from './dates'
import { PRIORITIES, type Priority, type Task, type TaskStatus } from './types'
import { belongsToDivision, taskMatchesDivision, type EmployeeDivisionScope } from './company-structure'

// Pure logic of the task list: search, filters, sort, «Мои задачи» and «Поставленные мной». The web app only keeps the
// state and renders; it has no test runner, so everything testable lives here.

/** What the list logic needs about a row; the web's TaskView fits as is. */
export interface TaskListItem {
  task: Task
  /** The responsible's name: the search finds a task by it too. */
  responsible?: PersonName & { divisionScope?: EmployeeDivisionScope; divisionIds?: string[] }
  responsibles?: (PersonName & { unitId?: string | null; divisionScope?: EmployeeDivisionScope; divisionIds?: string[] })[]
  /** Unit of the responsible. */
  unit: { id: string } | null
  hot: boolean
  overdue: boolean
}

/** Overdue; due today; within the next 7 days; later than that. Every task has a due date. */
export const DUE_FILTERS = ['overdue', 'today', 'week', 'later'] as const
export type DueFilter = (typeof DUE_FILTERS)[number]

export const DUE_FILTER_LABELS: Record<DueFilter, string> = {
  overdue: 'Просрочено',
  today: 'Сегодня',
  week: 'На неделе',
  later: 'Позже',
}

export const TASK_SORTS = ['urgency', 'due', 'created', 'priority'] as const
export type TaskSort = (typeof TASK_SORTS)[number]

export const TASK_SORT_LABELS: Record<TaskSort, string> = {
  urgency: 'По срочности',
  due: 'По сроку',
  created: 'По дате создания',
  priority: 'По приоритету',
}

export interface TaskFilters {
  employeeDivisionId?: string | null
  taskDivisionId?: string | null
  taskDivisionScope?: 'company' | 'unspecified' | null
  includeCompany?: boolean
  query: string
  responsibleId: string | null
  authorId: string | null
  unitId: string | null
  status: TaskStatus | null
  priority: Priority | null
  due: DueFilter | null
  /** Archive period: Moscow dates YYYY-MM-DD of completedAt, both ends inclusive, either may be null. */
  closedFrom: string | null
  closedTo: string | null
  /** Inclusive Moscow deadline bounds; independent of legacy completion bounds. */
  dueFrom?: string | null
  dueTo?: string | null
}

export const NO_FILTERS: TaskFilters = {
  query: '',
  responsibleId: null,
  authorId: null,
  unitId: null,
  status: null,
  priority: null,
  due: null,
  closedFrom: null,
  closedTo: null,
}

const DAY_MS = 86_400_000

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

export interface PersonName {
  firstName: string
  lastName: string
}

/** Search form of a text: any case, «ё» as «е» («отчет» finds «Отчёт»). */
export const normalizeSearch = (text: string): string => text.toLowerCase().replaceAll('ё', 'е')

/** Every word of the query occurs in the title, the description or the responsible's name, in any case, ё = е. */
export function matchesQuery(task: Pick<Task, 'title' | 'description'>, query: string, responsible?: PersonName, responsibles?: PersonName[]): boolean {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const name = (responsibles ?? (responsible ? [responsible] : [])).map(person => `${person.firstName} ${person.lastName}`).join('\n')
  const haystack = normalizeSearch(`${task.title}\n${task.description}\n${name}`)
  return words.every((word) => haystack.includes(word))
}

/** `today` is the Moscow date, YYYY-MM-DD. */
export function matchesDue(item: Pick<TaskListItem, 'task' | 'overdue'>, due: DueFilter, today: string): boolean {
  const { dueDate } = item.task
  switch (due) {
    case 'overdue':
      return item.overdue
    case 'today':
      return dueDate === today
    case 'week':
      return dueDate > today && dueDate <= addDays(today, 7)
    case 'later':
      return dueDate > addDays(today, 7)
  }
}

/** True when a closing period is set: the list then shows done tasks by itself. */
export const hasClosedPeriod = (filters: Pick<TaskFilters, 'closedFrom' | 'closedTo'>): boolean =>
  filters.closedFrom !== null || filters.closedTo !== null

/** Completed on a Moscow day inside [from, to]; an open end is unbounded. Never completed fails; from > to matches nothing. */
export function matchesClosedPeriod(task: Pick<Task, 'completedAt'>, from: string | null, to: string | null): boolean {
  if (from === null && to === null) return true
  if (!task.completedAt) return false
  const time = Date.parse(task.completedAt)
  if (Number.isNaN(time)) return false
  const day = moscowParts(new Date(time)).date
  return (from === null || day >= from) && (to === null || day <= to)
}

/** «Мои задачи»: the viewer is the responsible. */
export const isMine = (task: Pick<Task, 'responsibleId' | 'responsibleIds'>, userId: string): boolean => responsibleIdsOf(task).includes(userId)

/** «Поставленные мной»: the viewer is the author. */
export const isAuthored = (task: Pick<Task, 'authorId'>, userId: string): boolean => task.authorId === userId

export function hasActiveFilters(filters: TaskFilters): boolean {
  if (filters.employeeDivisionId || filters.taskDivisionId || filters.taskDivisionScope) return true
  return (
    filters.query.trim() !== '' ||
    filters.responsibleId !== null ||
    filters.authorId !== null ||
    filters.unitId !== null ||
    filters.status !== null ||
    filters.priority !== null ||
    filters.due !== null ||
    hasClosedPeriod(filters)
  )
}

/** Ids of tasks whose chat has the query's words (server search): they match even if title and description do not. */
export type ChatMatches = ReadonlySet<string>

/** The task is in the list only because of its chat: title, description and responsible do not match the query. */
export const matchedOnlyInChat = (item: Pick<TaskListItem, 'task' | 'responsible' | 'responsibles'>, query: string, chatMatches?: ChatMatches): boolean =>
  chatMatches?.has(item.task.id) === true && !matchesQuery(item.task, query, item.responsible, item.responsibles)

export function matchesFilters(item: TaskListItem, filters: TaskFilters, today: string, chatMatches?: ChatMatches): boolean {
  const { task } = item
  return (
    (matchesQuery(task, filters.query, item.responsible, item.responsibles) || chatMatches?.has(task.id) === true) &&
    (filters.responsibleId === null || responsibleIdsOf(task).includes(filters.responsibleId)) &&
    (filters.authorId === null || task.authorId === filters.authorId) &&
    (filters.unitId === null || item.unit?.id === filters.unitId || item.responsibles?.some(u => u.unitId === filters.unitId) === true) &&
    (!filters.employeeDivisionId || (item.responsibles ?? (item.responsible ? [item.responsible] : [])).some(u => belongsToDivision({ divisionScope: u.divisionScope ?? 'unspecified', divisionIds: u.divisionIds ?? [] }, filters.employeeDivisionId!))) &&
    taskMatchesDivision(task, filters.taskDivisionId ?? null, filters.includeCompany, filters.taskDivisionScope) &&
    (filters.status === null || task.status === filters.status) &&
    (filters.priority === null || task.priority === filters.priority) &&
    (filters.due === null || matchesDue(item, filters.due, today)) &&
    matchesClosedPeriod(task, filters.closedFrom, filters.closedTo) &&
    matchesDuePeriod(task, filters.dueFrom, filters.dueTo)
  )
}

export function matchesDuePeriod(task: Pick<Task, 'dueDate'>, from?: string | null, to?: string | null): boolean {
  if (!from && !to) return true
  return !!task.dueDate && (!from || task.dueDate >= from) && (!to || task.dueDate <= to)
}

/**
 * Filters combine (all must match); `mineOnly` keeps the viewer's own tasks, `authoredOnly` the ones they set.
 * The AI assistants (MCP) pass `mineOnly` alone.
 */
export function filterTasks<T extends TaskListItem>(
  items: readonly T[],
  filters: TaskFilters,
  today: string,
  viewer?: { id: string; mineOnly: boolean; authoredOnly?: boolean },
  chatMatches?: ChatMatches,
): T[] {
  return items.filter(
    (item) =>
      (!viewer?.mineOnly || isMine(item.task, viewer.id)) &&
      (!viewer?.authoredOnly || isAuthored(item.task, viewer.id)) &&
      matchesFilters(item, filters, today, chatMatches),
  )
}

// A date-only deadline lasts the whole day, so it sorts after any timed one.
const dueKey = (task: Task) => `${task.dueDate} ${task.dueTime ?? '24:00'}`
const priorityRank = (priority: Priority) => PRIORITIES.indexOf(priority)

/** Open before done; then hot, overdue, and the nearest deadline. */
export function compareByUrgency(a: TaskListItem, b: TaskListItem): number {
  const isDone = (item: TaskListItem) => Number(item.task.status === 'done')
  return (
    isDone(a) - isDone(b) ||
    Number(b.hot) - Number(a.hot) ||
    Number(b.overdue) - Number(a.overdue) ||
    dueKey(a.task).localeCompare(dueKey(b.task))
  )
}

const COMPARERS: Record<TaskSort, (a: TaskListItem, b: TaskListItem) => number> = {
  urgency: compareByUrgency,
  due: (a, b) => dueKey(a.task).localeCompare(dueKey(b.task)),
  // Newest first.
  created: (a, b) => b.task.createdAt.localeCompare(a.task.createdAt),
  // Hot first, then high, medium, low.
  priority: (a, b) => priorityRank(b.task.priority) - priorityRank(a.task.priority),
}

/** A sorted copy; ties fall back to urgency so the order is stable and sensible. */
export function sortTasks<T extends TaskListItem>(items: readonly T[], sort: TaskSort): T[] {
  const compare = COMPARERS[sort]
  return [...items].sort((a, b) => compare(a, b) || compareByUrgency(a, b))
}
