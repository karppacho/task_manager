import { allowedActions, participantIds, responsibleIdsOf, visibleAuthorId, canSee, canSeeThroughParticipation, TASK_REVIEW_HISTORY_EVENTS, type Actor, type Org, type Task, type VisibilityContext } from '@task-manager/shared/model'
import { and, asc, count, desc, eq, getTableColumns, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres'
import { alias, type AnyPgColumn, type PgDatabase } from 'drizzle-orm/pg-core'
import type * as schema from '../../db/schema'
import {
  attachments,
  checklistItems,
  dueChangeRequests,
  messages,
  taskCoexecutors,
  taskAdditionalResponsibles,
  taskAudienceOffices,
  taskAudienceUnits,
  taskEvents,
  taskObservers,
  tasks,
  users,
} from '../../db/schema'
import { EMPTY_COUNTER, toTask } from './mapping'

/** The database or an open transaction: both run the same queries. */
export type Conn = PgDatabase<NodePgQueryResultHKT, typeof schema>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Ids reach SQL as uuid; anything else would be a 500 from Postgres instead of a clean 4xx. */
export const isUuid = (value: string) => UUID.test(value)

export const EVENTS_LIMIT = 100

/** Tasks matching `where` (all when omitted) with participants and counters, in a fixed number of queries. */
export async function loadTasks(conn: Conn, where?: SQL): Promise<Task[]> {
  return withCounters(conn, await loadBareTasks(conn, where))
}

/**
 * The first, light phase of loadTasks: the rows of the tasks matching `where` (all when omitted) and their coexecutors, every counter
 * zero. Enough for canSee and for the window of the list; withCounters fills the numbers in for the tasks that are left.
 */
export async function loadBareTasks(conn: Conn, where?: SQL): Promise<Task[]> {
  const rows = await conn.select({ ...getTableColumns(tasks),
    additionalIds: sql<string[]>`array(select user_id from ${taskAdditionalResponsibles} where task_id=${tasks.id} order by user_id)`,
    officeIds: sql<string[]>`array(select office_id from ${taskAudienceOffices} where task_id=${tasks.id} order by office_id)`,
    unitIds: sql<string[]>`array(select unit_id from ${taskAudienceUnits} where task_id=${tasks.id} order by unit_id)`,
  }).from(tasks).where(where).orderBy(asc(tasks.createdAt), asc(tasks.id))
  if (rows.length === 0) return []

  // Sequential on purpose: inside a transaction all queries share one pg client. Joined to the same filter rather than
  // `task_id IN (every id)`: the list of ids is as long as the company's whole history.
  const coexecutors = await conn
    .select({ taskId: taskCoexecutors.taskId, userId: taskCoexecutors.userId })
    .from(taskCoexecutors)
    .innerJoin(tasks, eq(tasks.id, taskCoexecutors.taskId))
    .where(where)
    .orderBy(asc(taskCoexecutors.addedAt), asc(taskCoexecutors.userId))
  const coexecutorsByTask = new Map<string, string[]>()
  for (const { taskId, userId } of coexecutors) {
    coexecutorsByTask.set(taskId, [...(coexecutorsByTask.get(taskId) ?? []), userId])
  }
  const observers = await conn
    .select({ taskId: taskObservers.taskId, userId: taskObservers.userId })
    .from(taskObservers)
    .innerJoin(tasks, eq(tasks.id, taskObservers.taskId))
    .where(where)
    .orderBy(asc(taskObservers.addedAt), asc(taskObservers.userId))
  const observersByTask = new Map<string, string[]>()
  for (const { taskId, userId } of observers) {
    observersByTask.set(taskId, [...(observersByTask.get(taskId) ?? []), userId])
  }
  return rows.map((row) =>
    toTask(row, {
      responsibleIds: [row.responsibleId, ...row.additionalIds], audienceUnitIds: row.unitIds, audienceOfficeIds: row.officeIds,
      coexecutorIds: coexecutorsByTask.get(row.id) ?? [],
      observerIds: observersByTask.get(row.id) ?? [],
      subtasks: EMPTY_COUNTER,
      checklist: EMPTY_COUNTER,
      attachmentCount: 0,
      commentCount: 0,
    }),
  )
}

/** The second phase: the counters (subtasks, checklist, files, comments) of these tasks, which keep their order. */
export async function withCounters(conn: Conn, bare: Task[]): Promise<Task[]> {
  if (bare.length === 0) return bare
  const ids = bare.map((task) => task.id)

  const subtaskCounts = await conn
    .select({
      taskId: tasks.parentId,
      total: count(),
      done: sql<number>`count(*) filter (where ${tasks.status} = 'done')`.mapWith(Number),
    })
    .from(tasks)
    .where(inArray(tasks.parentId, ids))
    .groupBy(tasks.parentId)
  const checklistCounts = await conn
    .select({
      taskId: checklistItems.taskId,
      total: count(),
      done: sql<number>`count(*) filter (where ${checklistItems.done})`.mapWith(Number),
    })
    .from(checklistItems)
    .where(inArray(checklistItems.taskId, ids))
    .groupBy(checklistItems.taskId)
  // The required document is a file attached to the task itself, not to a chat message.
  const attachmentCounts = await conn
    .select({ taskId: attachments.taskId, total: count() })
    .from(attachments)
    .where(inArray(attachments.taskId, ids))
    .groupBy(attachments.taskId)
  const commentCounts = await conn
    .select({ taskId: messages.taskId, total: count() })
    .from(messages)
    .where(and(inArray(messages.taskId, ids), isNull(messages.deletedAt)))
    .groupBy(messages.taskId)

  const counters = (list: { taskId: string | null; total: number; done: number }[]) =>
    new Map(list.map((c) => [c.taskId, { done: c.done, total: c.total }]))
  const totals = (list: { taskId: string | null; total: number }[]) => new Map(list.map((c) => [c.taskId, c.total]))
  const subtasks = counters(subtaskCounts)
  const checklist = counters(checklistCounts)
  const files = totals(attachmentCounts)
  const comments = totals(commentCounts)

  return bare.map((task) => ({
    ...task,
    subtasks: subtasks.get(task.id) ?? EMPTY_COUNTER,
    checklist: checklist.get(task.id) ?? EMPTY_COUNTER,
    attachmentCount: files.get(task.id) ?? 0,
    commentCount: comments.get(task.id) ?? 0,
  }))
}

/** Responsible attributes for archive/history filters, including people beyond the primary row. */
export const assignedPeople = (condition: SQL) => sql`exists (select 1 from users member
  where (member.id = ${tasks.responsibleId} or exists (select 1 from ${taskAdditionalResponsibles} r where r.task_id=${tasks.id} and r.user_id=member.id))
    and (${condition}))`

export const assignedNames = sql`(select coalesce(string_agg(member.first_name || ' ' || member.last_name, chr(10)), '')
  from users member where member.id = ${tasks.responsibleId} or exists (
    select 1 from ${taskAdditionalResponsibles} r where r.task_id=${tasks.id} and r.user_id=member.id))`

export function authorFilter(org: Org, viewerId: string, wanted: string): SQL {
  const root = org.directionRootOf(viewerId)
  if (!root) return eq(tasks.authorId, wanted)
  const masked: string[] = []
  for (let id = org.managerOf(root); id; id = org.managerOf(id)) masked.push(id)
  if (!masked.length) return eq(tasks.authorId, wanted)
  const attributed = sql`case when ${tasks.visibility} in ('private','open') and ${inArray(tasks.authorId, masked)} then ${root}::uuid else ${tasks.authorId} end`
  return sql`${attributed} = ${wanted}::uuid`
}

type TaskColumns = { id: AnyPgColumn; authorId: AnyPgColumn; responsibleId: AnyPgColumn }

/** Someone of `userIds` is the author, responsible or a coexecutor of `t` (tasks or an alias of it). */
function participates(conn: Conn, t: TaskColumns, userIds: string[]): SQL {
  const coexecuted = conn
    .select({ id: taskCoexecutors.taskId })
    .from(taskCoexecutors)
    .where(inArray(taskCoexecutors.userId, userIds))
  return or(inArray(t.authorId, userIds), assignedTo(conn, t, userIds), inArray(t.id, coexecuted))!
}

export function assignedTo(conn: Conn, t: Pick<TaskColumns, 'id' | 'responsibleId'>, ids: string[]): SQL {
  return or(inArray(t.responsibleId, ids), inArray(t.id, conn.select({ id: taskAdditionalResponsibles.taskId }).from(taskAdditionalResponsibles).where(inArray(taskAdditionalResponsibles.userId, ids))))!
}

/**
 * Coarse SQL filter matching canSee for someone without right 5 («Видеть все задачи»; the owner and administrators hold
 * it and are not filtered at all). `scopeIds` is the person and everyone below them (org.subtreeOf): tasks someone of
 * them takes part in, subtasks of those, and parents of subtasks they take part in. Direct observation is an independent
 * OR for this actor alone, outside the family/tree branches. Each row is confirmed with canSee.
 */
export function visibleTo(conn: Conn, org: Org, actor: Actor): SQL {
  const ids = [...org.subtreeOf(actor.id)]
  const scope = actor.taskVisibilityScope
  const p = alias(tasks, 'p')
  const participated = conn.select({ id: p.id }).from(p).where(and(eq(p.visibility, 'legacy'), participates(conn, p, ids)))
  const parentsOfParticipated = conn
    .select({ id: p.parentId })
    .from(p)
    .where(and(eq(p.visibility, 'legacy'), participates(conn, p, ids), isNotNull(p.parentId)))
  return or(
    inArray(tasks.id, conn.select({ id: taskObservers.taskId }).from(taskObservers).where(eq(taskObservers.userId, actor.id))),
    participates(conn, tasks, ids),
    and(eq(tasks.visibility, 'legacy'), or(inArray(tasks.parentId, participated), inArray(tasks.id, parentsOfParticipated))),
    inArray(tasks.parentId, conn.select({ id: p.id }).from(p).where(assignedTo(conn, p, [actor.id]))),
    and(eq(tasks.visibility, 'open'), or(
      inArray(tasks.id, conn.select({ id: taskAudienceUnits.taskId }).from(taskAudienceUnits).innerJoin(users, eq(users.unitId, taskAudienceUnits.unitId)).where(eq(users.id, actor.id))),
      inArray(tasks.id, conn.select({ id: taskAudienceOffices.taskId }).from(taskAudienceOffices).innerJoin(users, eq(users.officeId, taskAudienceOffices.officeId)).where(eq(users.id, actor.id))),
      scope?.unitIds.length
        ? inArray(tasks.id, conn.select({ id: taskAudienceUnits.taskId }).from(taskAudienceUnits).where(inArray(taskAudienceUnits.unitId, scope.unitIds)))
        : undefined,
      scope?.officeIds.length
        ? inArray(tasks.id, conn.select({ id: taskAudienceOffices.taskId }).from(taskAudienceOffices).where(inArray(taskAudienceOffices.officeId, scope.officeIds)))
        : undefined,
    )),
  )!
}

/** The task, its parent and its subtasks: everything canSee and allowedActions need about one task. */
export function loadFamily(conn: Conn, taskId: string): Promise<Task[]> {
  const p = alias(tasks, 'p')
  const parentOf = conn.select({ id: p.parentId }).from(p).where(eq(p.id, taskId))
  return loadTasks(conn, or(eq(tasks.id, taskId), eq(tasks.parentId, taskId), inArray(tasks.id, parentOf)))
}

export const participantsOf = participantIds

/**
 * Who takes part in each task of a family, and how the tasks hang together, as one string. Two readings of a family with
 * different keys: who sees which of its tasks (canSee) may have changed between them.
 */
export function participantsKey(family: readonly Task[]): string {
  return [...family]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((task) => JSON.stringify([task.id, task.parentId, task.authorId, responsibleIdsOf(task), task.visibility, task.audienceUnitIds, task.audienceOfficeIds, [...task.coexecutorIds].sort(), [...task.observerIds].sort()]))
    .join('\n')
}

/** Visibility context for `task` from a set of loaded tasks that contains its parent and subtasks. */
export function contextFrom(task: Task, byId: Map<string, Task>, children: Task[], org: Org): VisibilityContext {
  return {
    org,
    parent: task.parentId === null ? undefined : byId.get(task.parentId),
    subtaskParticipantIds: children.filter(child => !child.visibility || child.visibility === 'legacy').flatMap(participantsOf),
  }
}

/** The tasks of `loaded` that `actor` sees (canSee row by row); `loaded` holds the parent and every subtask of each task it has. */
export function keepVisible(actor: Actor, loaded: Task[], org: Org, project = true): Task[] {
  const byId = new Map(loaded.map((task) => [task.id, task]))
  const children = new Map<string, Task[]>()
  for (const task of loaded) {
    if (task.parentId !== null) children.set(task.parentId, [...(children.get(task.parentId) ?? []), task])
  }
  return loaded.flatMap((task) => {
    const ctx = contextFrom(task, byId, children.get(task.id) ?? [], org)
    if (!canSee(actor, task, ctx)) return []
    return [project ? taskForViewer(actor, task, ctx, children.get(task.id) ?? []) : task]
  })
}

/** An observer of a parent cannot infer hidden child progress from its grouped counters. */
export function taskForViewer(actor: Actor, task: Task, ctx: VisibilityContext, children: readonly Task[] = []): Task {
  const authorId = visibleAuthorId(task, actor.id, ctx.org)
  const reviewRequired = task.authorId !== task.responsibleId || responsibleIdsOf(task).length > 1
  const viewerActions = allowedActions(actor, task, ctx)
  if ((!task.visibility || task.visibility === 'legacy') && children.every(child => !child.visibility || child.visibility === 'legacy') && canSeeThroughParticipation(actor, task, ctx)) return { ...task, viewerActions, reviewRequired }
  const visible = children.filter((child) => canSee(actor, child, { org: ctx.org, parent: task }))
  return { ...task, authorId, viewerActions, reviewRequired, subtasks: { total: visible.length, done: visible.filter((child) => child.status === 'done').length } }
}

/** Row lock so concurrent changes to one task apply one after another. */
export interface TaskLockOptions { noWait?: boolean }

export async function lockTask(conn: Conn, taskId: string, options: TaskLockOptions = {}): Promise<void> {
  await conn.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for('update', options.noWait ? { noWait: true } : undefined)
}

/** Status changes in a family serialize on the parent before any child row. Parent IDs are immutable. */
export async function lockTaskFamily(conn: Conn, taskId: string, options: TaskLockOptions = {}): Promise<void> {
  const [row] = await conn.select({ parentId: tasks.parentId }).from(tasks).where(eq(tasks.id, taskId))
  if (row?.parentId) await lockTask(conn, row.parentId, options)
  await lockTask(conn, taskId, options)
}

/**
 * The open subtasks of a task, locked in id order (after the parent, like decideHotRequest) so the decision
 * to close them together with the parent is made on a list nobody changes meanwhile.
 */
export async function lockOpenSubtasks(conn: Conn, parentId: string, options: TaskLockOptions = {}): Promise<Task[]> {
  const rows = await conn
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.parentId, parentId), ne(tasks.status, 'done')))
    .orderBy(asc(tasks.id))
    .for('update', options.noWait ? { noWait: true } : undefined)
  if (rows.length === 0) return []
  return loadTasks(conn, inArray(tasks.id, rows.map((row) => row.id)))
}

/** «Имя Фамилия» by user id. */
export async function fullNames(conn: Conn, ids: string[]): Promise<Map<string, string>> {
  const valid = [...new Set(ids)].filter(isUuid)
  if (valid.length === 0) return new Map()
  const rows = await conn
    .select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
    .from(users)
    .where(inArray(users.id, valid))
  return new Map(rows.map((row) => [row.id, `${row.firstName} ${row.lastName}`]))
}

/** The responsible's hot tasks that are not done and not declined (the same rule as the hot index). */
export async function openHotTaskIds(conn: Conn, responsibleId: string): Promise<string[]> {
  const rows = await conn
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(assignedTo(conn, tasks, [responsibleId]), eq(tasks.priority, 'hot'), ne(tasks.status, 'done'), isNull(tasks.declinedAt)),
    )
  return rows.map((row) => row.id)
}

export async function findUser(conn: Conn, userId: string) {
  if (!isUuid(userId)) return undefined
  const [row] = await conn.select().from(users).where(eq(users.id, userId))
  return row
}

export async function activeUserIds(conn: Conn, userIds: string[]): Promise<Set<string>> {
  const valid = userIds.filter(isUuid)
  if (valid.length === 0) return new Set()
  const rows = await conn
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, valid), isNull(users.disabledAt)))
  return new Set(rows.map((row) => row.id))
}

export function loadChecklist(conn: Conn, taskId: string) {
  return conn
    .select()
    .from(checklistItems)
    .where(eq(checklistItems.taskId, taskId))
    .orderBy(asc(checklistItems.sort), asc(checklistItems.createdAt))
}

export async function findChecklistItem(conn: Conn, itemId: string) {
  if (!isUuid(itemId)) return undefined
  const [row] = await conn.select().from(checklistItems).where(eq(checklistItems.id, itemId))
  return row
}

export async function nextChecklistSort(conn: Conn, taskId: string): Promise<number> {
  const [row] = await conn
    .select({ max: sql<number>`coalesce(max(${checklistItems.sort}), 0)`.mapWith(Number) })
    .from(checklistItems)
    .where(eq(checklistItems.taskId, taskId))
  return (row?.max ?? 0) + 1
}

export function loadEvents(conn: Conn, taskId: string) {
  return conn
    .select()
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(desc(taskEvents.at), desc(taskEvents.id))
    .limit(EVENTS_LIMIT)
}

const progressEvents = new Set<string>(['task_created', 'task_started', 'task_reopened', 'task_declined', ...TASK_REVIEW_HISTORY_EVENTS])

/** Read the last workflow transition, even when later discussion fills the whole history page. */
export async function currentReturnReason(conn: Conn, taskId: string, events: ReadonlyArray<Pick<typeof taskEvents.$inferSelect, 'type' | 'payload'>>) {
  let latest = events.find(event => progressEvents.has(event.type))
  if (!latest && events.length === EVENTS_LIMIT) {
    const [transition] = await conn.select({ type: taskEvents.type, payload: taskEvents.payload }).from(taskEvents)
      .where(and(eq(taskEvents.taskId, taskId), inArray(taskEvents.type, [...progressEvents])))
      .orderBy(desc(taskEvents.at), desc(taskEvents.id)).limit(1)
    latest = transition
  }
  if (latest?.type === 'task_returned' && typeof latest.payload.comment === 'string') {
    return latest.payload.comment.trim() || undefined
  }
  return undefined
}

/** Full review intervals for calculations; never share the details UI's event limit. */
export function loadReviewHistory(conn: Conn, taskId: string) {
  return conn.select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), inArray(taskEvents.type, [...TASK_REVIEW_HISTORY_EVENTS])))
    .orderBy(asc(taskEvents.at), asc(taskEvents.id))
}

export async function latestSubmission(conn: Conn, taskId: string) {
  const [event] = await conn.select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'task_submitted')))
    .orderBy(desc(taskEvents.at), desc(taskEvents.id)).limit(1)
  return event
}

/** A decline belongs to the responsible who performed it, even when it is outside the visible history page. */
export async function activeDeclinerId(conn: Conn, task: Pick<Task, 'id' | 'responsibleId' | 'declinedAt'>): Promise<string | null> {
  if (task.declinedAt === null) return null
  const [event] = await conn.select({ actorId: taskEvents.actorId }).from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_declined')))
    .orderBy(desc(taskEvents.at), desc(taskEvents.id)).limit(1)
  return event?.actorId ?? task.responsibleId
}

export async function findPendingDueRequest(conn: Conn, taskId: string) {
  const [row] = await conn
    .select()
    .from(dueChangeRequests)
    .where(and(eq(dueChangeRequests.taskId, taskId), eq(dueChangeRequests.state, 'pending')))
  return row
}

export async function findDueRequest(conn: Conn, requestId: string) {
  if (!isUuid(requestId)) return undefined
  const [row] = await conn.select().from(dueChangeRequests).where(eq(dueChangeRequests.id, requestId))
  return row
}
