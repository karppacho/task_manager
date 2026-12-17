import { hasRight, normalizeSearch, type Actor, type Org, type TaskHistoryPage, type TaskHistoryQuery } from '@task-manager/shared/model'
import { and, desc, eq, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { tasks, userDivisions, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import { tasksByIds } from './archive'
import { isUuid, assignedNames, assignedPeople, assignedTo, authorFilter, visibleTo, type Conn } from './repository'

const cursorOf = sql<string>`to_char(${tasks.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || ${tasks.id}`
const contains = (word: string) => `%${word.replace(/[\\%_]/g, '\\$&')}%`

function beforeHistory(cursor: string): SQL {
  const [at, id, ...rest] = cursor.split('|')
  if (!at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString().slice(0, 10) !== at.slice(0, 10) || !id || !isUuid(id) || rest.length) {
    throw apiError(400, 'validation', { message: 'Неверное начало страницы истории (before)' })
  }
  return sql`(${tasks.createdAt}, ${tasks.id}) < (${at}::timestamptz, ${id}::uuid)`
}

/** A page is cut only after full-family authorization/projection, including its lookahead. */
export async function historyPage(conn: Conn, actor: Actor, org: Org, query: TaskHistoryQuery): Promise<TaskHistoryPage> {
  const responsible = alias(users, 'history_responsible')
  const where: SQL[] = []
  if (query.before) where.push(beforeHistory(query.before))
  if (query.responsibleId) where.push(assignedTo(conn, tasks, [query.responsibleId]))
  if (query.authorId) where.push(authorFilter(org, actor.id, query.authorId))
  if (query.unitId) where.push(assignedPeople(sql`member.unit_id = ${query.unitId}::uuid`))
  if (query.status) where.push(eq(tasks.status, query.status))
  if (query.priority) where.push(eq(tasks.priority, query.priority))
  if (query.taskDivisionId) where.push(or(eq(tasks.divisionId, query.taskDivisionId), query.includeCompany ? eq(tasks.divisionScope, 'company') : sql`false`)!)
  if (query.taskDivisionScope) where.push(eq(tasks.divisionScope, query.taskDivisionScope))
  if (query.employeeDivisionId) where.push(assignedPeople(sql`member.division_scope='all' or (member.division_scope='selected'
    and exists(select 1 from ${userDivisions} d where d.user_id=member.id and d.division_id=${query.employeeDivisionId}::uuid))`))
  const completedDay = sql`(${tasks.completedAt} at time zone 'Europe/Moscow')::date`
  if (query.from) where.push(sql`${completedDay} >= ${query.from}::date`)
  if (query.to) where.push(sql`${completedDay} <= ${query.to}::date`)
  if (query.dueFrom) where.push(sql`${tasks.dueDate} >= ${query.dueFrom}::date AND ${tasks.dueDate} <= ${query.dueTo}::date`)
  if (query.windowFrom) {
    const createdDay = sql`(${tasks.createdAt} at time zone 'Europe/Moscow')::date`
    where.push(sql`${createdDay} <= ${query.windowTo}::date AND greatest(${createdDay}, coalesce(${tasks.dueDate}, ${createdDay})) >= ${query.windowFrom}::date`)
  }
  const haystack = sql`replace(lower(${tasks.title} || chr(10) || ${tasks.description} || chr(10) || ${assignedNames}), 'ё', 'е')`
  for (const word of [...new Set(normalizeSearch(query.q ?? '').split(/\s+/).filter(Boolean))].slice(0, 8)) where.push(sql`${haystack} LIKE ${contains(word)}`)
  if (!hasRight(actor, 'see_all_tasks')) where.push(visibleTo(conn, org, actor))

  // Bounded scans avoid hydrating the entire company history for a small page. A rejected
  // coarse candidate can never create a cursor, a count, or a false has-more indicator.
  const authorized: { id: string; cursor: string }[] = []
  const context = new Map<string, TaskHistoryPage['tasks'][number]>()
  let scan: string | undefined
  const batchSize = Math.max(100, query.limit + 1)
  while (authorized.length <= query.limit) {
    const rows = await conn.select({ id: tasks.id, cursor: cursorOf }).from(tasks)
      .innerJoin(responsible, eq(responsible.id, tasks.responsibleId))
      .where(and(...where, ...(scan ? [beforeHistory(scan)] : [])))
      .orderBy(desc(tasks.createdAt), desc(tasks.id)).limit(batchSize)
    if (!rows.length) break
    const visible = await tasksByIds(conn, actor, org, rows.map((row) => row.id))
    const allowed = new Set(visible.map((task) => task.id))
    for (const task of visible) context.set(task.id, task)
    authorized.push(...rows.filter((row) => allowed.has(row.id)))
    if (rows.length < batchSize) break
    scan = rows[rows.length - 1]!.cursor
  }
  const page = authorized.slice(0, query.limit)
  const families = new Set(page.map(({ id }) => { const task = context.get(id)!; return task.parentId ?? task.id }))
  const next = authorized.length > query.limit ? page[page.length - 1]!.cursor : null
  return {
    tasks: [...context.values()].filter((task) => families.has(task.parentId ?? task.id)),
    matchingIds: page.map((row) => row.id), next, complete: next === null,
  }
}
