import {
  hasRight,
  LAST_DAYS,
  moscowParts,
  normalizeSearch,
  type Actor,
  type Org,
  type Task,
  type TaskArchivePage,
  type TaskArchiveQuery,
} from '@task-manager/shared/model'
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { taskObservers, tasks, userDivisions, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import { isUuid, keepVisible, loadTasks, assignedNames, assignedPeople, assignedTo, authorFilter, visibleTo, type Conn } from './repository'

// Tasks outside the window of the list («Долг» 16): the web keeps open tasks and those done within LAST_DAYS; an older one comes by
// its id (a link, a match of the chat search) or a page of the archive («Показать ещё», the search and the filters over old tasks).

const MOSCOW_OFFSET = '+03:00'
const DAY_MS = 86_400_000

/**
 * Where the window of the list starts: midnight (Moscow) LAST_DAYS - 1 days before today, so the last LAST_DAYS days with today
 * among them — the span of the pulse's «в срок за 30 дней», which the employee page lists as «Завершённые».
 */
export function doneWindowStart(now: Date): Date {
  const first = new Date(Date.parse(`${moscowParts(now).date}T00:00:00Z`) - (LAST_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
  return new Date(`${first}T00:00:00${MOSCOW_OFFSET}`)
}

/**
 * The tasks of `visible` (what canSee lets the viewer have, subtasks included) that the list keeps: a family — a top-level task and
 * its subtasks — stays whole while any member of it is open or was done since `since`. That is every open task, every task done
 * in the window, every subtask of a task that stays, and the parent of a subtask that stays (an open subtask of a long closed
 * parent happens). Applied after canSee, which needs the parent and the subtasks of each row; a parent the viewer does not see is
 * just not there to be brought in.
 */
export function keepWindow(visible: readonly Task[], since: Date): Task[] {
  const from = since.getTime()
  const alive = new Set<string>()
  for (const task of visible) {
    if (task.status !== 'done' || task.completedAt === null || Date.parse(task.completedAt) >= from) alive.add(task.parentId ?? task.id)
  }
  return visible.filter((task) => alive.has(task.parentId ?? task.id))
}

/**
 * The SQL side of keepWindow, for the first phase of loading the list: only the families (a top-level task and its subtasks) with a
 * member that is open or was done since `since`. Without it the whole history of the company is read for a few hundred tasks. It
 * judges a family by every member of it, keepWindow by those the viewer sees, so it keeps at least what keepWindow keeps and
 * keepWindow still decides, after canSee.
 */
export function windowFamilies(conn: Conn, since: Date): SQL {
  const f = alias(tasks, 'f')
  const alive = conn
    .select({ id: sql<string>`coalesce(${f.parentId}, ${f.id})` })
    .from(f)
    .where(or(ne(f.status, 'done'), isNull(f.completedAt), gte(f.completedAt, since)))
  return sql`coalesce(${tasks.parentId}, ${tasks.id}) in (${alive})`
}

/**
 * The visible ones of `ids`, each with its family — its top-level task and every subtask of it the viewer sees — as the list shows a
 * task: a card needs its subtasks, a subtask its parent.
 */
export async function tasksByIds(conn: Conn, actor: Actor, org: Org, ids: string[]): Promise<Task[]> {
  const wanted = [...new Set(ids)].filter(isUuid)
  if (wanted.length === 0) return []
  const p = alias(tasks, 'p')
  const tops = conn
    .select({ id: sql<string>`coalesce(${p.parentId}, ${p.id})` })
    .from(p)
    .where(inArray(p.id, wanted))
  // Whole families: canSee of a parent needs all its subtasks, and of a subtask its parent.
  const visible = keepVisible(actor, await loadTasks(conn, or(inArray(tasks.id, tops), inArray(tasks.parentId, tops))), org)
  const asked = new Set(wanted)
  const shown = new Set(visible.filter((task) => asked.has(task.id)).map((task) => task.parentId ?? task.id))
  return visible.filter((task) => shown.has(task.parentId ?? task.id))
}

const ZONE = 'Europe/Moscow'
/**
 * Where the next page starts: the completion with Postgres' microseconds and the id, so two tasks completed at one instant (a parent
 * and the tasks closed with it, say) never fall between two pages, and a JS Date cannot round the instant.
 */
const CURSOR = sql<string>`to_char(${tasks.completedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || ${tasks.id}`

/**
 * An instant as the server writes it (CURSOR, doneSince): ISO with a zone. Date.parse alone takes far more («12», «Nov 4 2026 …») than
 * Postgres' ::timestamptz, and the difference came back as a 500 with a stack in the log for a client's mistake (review R1).
 */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/

/** Before the cursor: `<instant>|<id>` from `next`, or a bare instant (the workspace's doneSince) for the first page past the window. */
function before(cursor: string): SQL {
  const [at, id, ...rest] = cursor.split('|')
  const valid =
    at !== undefined &&
    INSTANT.test(at) &&
    isCalendarDay(at.slice(0, 10)) &&
    !Number.isNaN(Date.parse(at)) &&
    rest.length === 0 &&
    (id === undefined || isUuid(id))
  if (!valid) throw apiError(400, 'validation', { message: 'Неверное начало страницы архива (before)' })
  if (id === undefined) return lt(tasks.completedAt, new Date(at))
  return sql`(${tasks.completedAt}, ${tasks.id}) < (${at}::timestamptz, ${id}::uuid)`
}

/** A day that exists: «2026-02-30» passes the pattern and Date.parse (V8 makes it 2 March), not Postgres (review R2: a 500). */
const isCalendarDay = (day: string) => {
  const time = Date.parse(`${day}T00:00:00Z`)
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day
}

/** The words of the search asked at most, as in the search of the chats: each is a LIKE over every done task. */
const ARCHIVE_WORDS = 8

/** A word of the search inside LIKE: its own % and _ are plain characters (backslash is the default escape). */
const contains = (word: string) => `%${word.replace(/[\\%_]/g, '\\$&')}%`

/**
 * One page of the archive: done top-level tasks the viewer sees, newest completion first, filtered as the board filters
 * (matchesFilters: the words of `q` in the title, the description or the responsible's name; the responsible's department; the
 * Moscow day of completion), followed by the subtasks of them the viewer sees.
 */
export async function archivePage(conn: Conn, actor: Actor, org: Org, query: TaskArchiveQuery): Promise<TaskArchivePage> {
  const responsible = alias(users, 'responsible')
  // Directly observed old subtasks remain reachable without admitting their hidden parent.
  const observed = conn.select({ id: taskObservers.taskId }).from(taskObservers).where(eq(taskObservers.userId, actor.id))
  const visibility = hasRight(actor, 'see_all_tasks') ? undefined : visibleTo(conn, org, actor)
  const readableParents = conn.select({ id: tasks.id }).from(tasks).where(visibility)
  const where: SQL[] = [eq(tasks.status, 'done'), or(isNull(tasks.parentId), inArray(tasks.id, observed), and(ne(tasks.visibility, 'legacy'), notInArray(tasks.parentId, readableParents)))!, isNotNull(tasks.completedAt)]
  if (query.before) where.push(before(query.before))
  if (query.responsibleId) where.push(assignedTo(conn, tasks, [query.responsibleId]))
  if (query.authorId) where.push(authorFilter(org, actor.id, query.authorId))
  if (query.unitId) where.push(assignedPeople(sql`member.unit_id = ${query.unitId}::uuid`))
  if (query.priority) where.push(eq(tasks.priority, query.priority))
  if (query.taskDivisionId) where.push(or(eq(tasks.divisionId, query.taskDivisionId), query.includeCompany ? eq(tasks.divisionScope, 'company') : sql`false`)!)
  if (query.taskDivisionScope) where.push(eq(tasks.divisionScope, query.taskDivisionScope))
  if (query.employeeDivisionId) where.push(assignedPeople(sql`member.division_scope='all' or (member.division_scope='selected'
    and exists(select 1 from ${userDivisions} d where d.user_id=member.id and d.division_id=${query.employeeDivisionId}::uuid))`))
  const day = sql`(${tasks.completedAt} at time zone ${ZONE})::date`
  if (query.from) where.push(sql`${day} >= ${query.from}::date`)
  if (query.to) where.push(sql`${day} <= ${query.to}::date`)
  // The board's haystack (matchesQuery): title, description and «Имя Фамилия» of the responsible, a line apart.
  const haystack = sql`replace(lower(${tasks.title} || chr(10) || ${tasks.description} || chr(10) || ${assignedNames}), 'ё', 'е')`
  const words = [...new Set(normalizeSearch(query.q ?? '').split(/\s+/).filter(Boolean))].slice(0, ARCHIVE_WORDS)
  for (const word of words) where.push(sql`${haystack} LIKE ${contains(word)}`)
  // Right 5 sees every task; anyone else gets the same coarse filter as the workspace, each row confirmed with canSee below.
  if (visibility) where.push(visibility)

  const rows = await conn
    .select({ id: tasks.id, cursor: CURSOR })
    .from(tasks)
    .innerJoin(responsible, eq(responsible.id, tasks.responsibleId))
    .where(and(...where))
    .orderBy(desc(tasks.completedAt), desc(tasks.id))
    .limit(query.limit + 1)
  const page = rows.slice(0, query.limit)
  if (page.length === 0) return { tasks: [], next: null }
  const next = rows.length > query.limit ? page[page.length - 1]!.cursor : null

  const ids = page.map((row) => row.id)
  const visible = await tasksByIds(conn, actor, org, ids)
  const rank = new Map(ids.map((id, index) => [id, index]))
  const tops = visible.filter((task) => rank.has(task.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
  const shown = new Set(tops.map((task) => task.id))
  return { tasks: [...tops, ...visible.filter((task) => !shown.has(task.id) && task.parentId !== null && shown.has(task.parentId))], next }
}
