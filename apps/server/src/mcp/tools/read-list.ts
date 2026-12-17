import { responsibleIdsOf } from '@task-manager/shared/model'
import {
  filterTasks,
  isOverdue,
  moscowParts,
  NO_FILTERS,
  type Priority,
  type Task,
  type TaskFilters,
  type TaskListItem,
  type TaskStatus,
} from '@task-manager/shared/model'
import type { Directory } from '../common'
import { encodeCursor } from './read-cursor'

/** list_tasks: the filters of the web list, a stable order and keyset pages. */

export const LIST_DEFAULT = 40
export const LIST_MAX = 100

/** What the list is sorted by: due date, due time, creation, id. A cursor carries the key of the last task of a page. */
export interface SortKey {
  d: string
  t: string | null
  c: string
  i: string
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
// A date-only deadline lasts the whole day, so it comes after the timed tasks of that day.
const timeKey = (time: string | null) => time ?? '24:00'

export const sortKeyOf = (task: Task): SortKey => ({ d: task.dueDate, t: task.dueTime, c: task.createdAt, i: task.id })

export function compareKeys(a: SortKey, b: SortKey): number {
  return compareText(a.d, b.d) || compareText(timeKey(a.t), timeKey(b.t)) || compareText(a.c, b.c) || compareText(a.i, b.i)
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const CREATED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The sort key inside a decoded cursor, or null when the cursor is not one a page of list_tasks produced. */
export function parseSortKey(raw: Record<string, unknown> | null): SortKey | null {
  if (!raw) return null
  const { d, t, c, i } = raw
  if (typeof d !== 'string' || !DATE.test(d) || Number.isNaN(Date.parse(d))) return null
  if (t !== null && (typeof t !== 'string' || !TIME.test(t))) return null
  if (typeof c !== 'string' || !CREATED.test(c) || typeof i !== 'string' || !ID.test(i)) return null
  return { d, t, c, i }
}

export interface Page {
  tasks: Task[]
  /** Everything that matches the filters, not just this page. */
  total: number
  hasMore: boolean
  nextCursor: string | null
}

/** The tasks after `after` (the start when null) in the stable order, `limit` of them. */
export function paginate(tasks: readonly Task[], limit: number, after: SortKey | null): Page {
  const keyed = tasks.map((task) => ({ task, key: sortKeyOf(task) })).sort((a, b) => compareKeys(a.key, b.key))
  const rest = after ? keyed.filter((entry) => compareKeys(entry.key, after) > 0) : keyed
  const page = rest.slice(0, limit)
  const last = page.at(-1)
  const hasMore = rest.length > page.length
  return {
    tasks: page.map((entry) => entry.task),
    total: keyed.length,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor(last.key) : null,
  }
}

/** The list_tasks filters after the names were turned into ids; every set filter must match. */
export interface ListCriteria {
  employeeDivisionId?: string | null
  taskDivisionId?: string | null
  includeCompany?: boolean
  query: string
  responsibleId: string | null
  authorId: string | null
  /** The unit of the responsible, as in the web. */
  unitId: string | null
  status: TaskStatus | null
  priority: Priority | null
  /** Moscow dates of the due day, both ends inclusive. */
  dueFrom: string | null
  dueTo: string | null
  /** Moscow dates of completion, both ends inclusive (the web's «Закрыта с … по …»). */
  closedFrom: string | null
  closedTo: string | null
  mine: boolean
  onlyOverdue: boolean
  level: 'top' | 'sub' | null
  declined: boolean | null
  cancelled: boolean | null
}

/**
 * The visible tasks that pass the criteria. The filters of the web list (matchesFilters: words in the title, the
 * description or the responsible's name, or found in the chat; people; unit; status; priority; closing period)
 * come from the shared model, the rest is MCP-only. Done tasks are in the list unless a filter drops them, so a
 * closing period needs nothing extra to show them.
 */
export function matchingTasks(dir: Directory, criteria: ListCriteria, now: Date, chatMatches?: ReadonlySet<string>): Task[] {
  const items: TaskListItem[] = dir.tasks.map((task) => {
    const responsible = dir.byId.get(task.responsibleId)
    return {
      task,
      responsible,
      responsibles: responsibleIdsOf(task).flatMap(id => dir.byId.get(id) ?? []),
      unit: responsible?.unitId ? { id: responsible.unitId } : null,
      hot: task.priority === 'hot' && task.status !== 'done',
      overdue: isOverdue(task, now),
    }
  })
  const filters: TaskFilters = {
    ...NO_FILTERS,
    query: criteria.query,
    responsibleId: criteria.responsibleId,
    authorId: criteria.authorId,
    unitId: criteria.unitId,
    employeeDivisionId: criteria.employeeDivisionId,
    taskDivisionId: criteria.taskDivisionId,
    includeCompany: criteria.includeCompany,
    status: criteria.status,
    priority: criteria.priority,
    closedFrom: criteria.closedFrom,
    closedTo: criteria.closedTo,
  }
  return filterTasks(items, filters, moscowParts(now).date, { id: dir.me.id, mineOnly: criteria.mine }, chatMatches)
    .filter(({ task, overdue }) => {
      if (criteria.onlyOverdue && !overdue) return false
      if (criteria.level && (criteria.level === 'top') !== (task.parentId === null)) return false
      if (criteria.declined !== null && criteria.declined !== (task.declinedAt !== null)) return false
      if (criteria.cancelled !== null && criteria.cancelled !== task.cancelled) return false
      if (criteria.dueFrom && task.dueDate < criteria.dueFrom) return false
      if (criteria.dueTo && task.dueDate > criteria.dueTo) return false
      return true
    })
    .map(({ task }) => task)
}
