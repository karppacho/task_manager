import { responsibleIdsOf } from '@task-manager/shared/model'
import type { HotRequestDto, Task } from '@task-manager/shared/model'
import { and, eq, inArray, or } from 'drizzle-orm'
import { hotRequests, tasks, type HotRequest } from '../../db/schema'
import type { EventLog } from './events'
import { isUuid, loadTasks, type Conn } from './repository'

export interface HotRequestTitles {
  taskTitle: string
  holderTaskTitle: string
}

export const toHotRequestDto = (row: HotRequest, titles: HotRequestTitles): HotRequestDto => ({
  id: row.id,
  taskId: row.taskId,
  taskTitle: titles.taskTitle,
  holderTaskId: row.holderTaskId,
  holderTaskTitle: titles.holderTaskTitle,
  requestedBy: row.requestedBy,
  comment: row.comment,
  state: row.state,
  createdAt: row.createdAt.toISOString(),
  decidedBy: row.decidedBy,
  decisionComment: row.decisionComment,
})

export async function findHotRequest(conn: Conn, requestId: string) {
  if (!isUuid(requestId)) return undefined
  const [row] = await conn.select().from(hotRequests).where(eq(hotRequests.id, requestId))
  return row
}

/** Open requests where the task asks or is the one asked to give way. */
export function pendingHotRequestsOf(conn: Conn, taskId: string) {
  return conn
    .select()
    .from(hotRequests)
    .where(and(eq(hotRequests.state, 'pending'), or(eq(hotRequests.taskId, taskId), eq(hotRequests.holderTaskId, taskId))))
    .orderBy(hotRequests.createdAt)
}

/** The open requests of a task with both titles, for its card. */
export async function pendingHotRequestDtos(conn: Conn, taskId: string): Promise<HotRequestDto[]> {
  const rows = await pendingHotRequestsOf(conn, taskId)
  if (rows.length === 0) return []
  const ids = [...new Set(rows.flatMap((row) => [row.taskId, row.holderTaskId]))]
  const titles = new Map((await conn.select({ id: tasks.id, title: tasks.title }).from(tasks).where(inArray(tasks.id, ids))).map((t) => [t.id, t.title]))
  return rows.map((row) =>
    toHotRequestDto(row, { taskTitle: titles.get(row.taskId) ?? '', holderTaskTitle: titles.get(row.holderTaskId) ?? '' }),
  )
}

/** Why a request no longer makes sense, or null while it does. */
export function staleReason(asking: Task | undefined, holder: Task | undefined): string | null {
  if (!asking || !holder) return 'задача удалена'
  if (asking.status === 'review' || holder.status === 'review') return 'задача на проверке'
  if (asking.status === 'done') return 'задача, для которой просили «Горит», закрыта'
  if (holder.status === 'done') return 'горящая задача закрыта'
  if (holder.priority !== 'hot' || holder.declinedAt !== null) return 'с горящей задачи уже снят флаг'
  if (asking.priority === 'hot') return 'задача уже горит'
  if (!responsibleIdsOf(asking).some(id => responsibleIdsOf(holder).includes(id))) return 'у задач разные ответственные'
  return null
}

async function loadPair(conn: Conn, request: HotRequest): Promise<[Task | undefined, Task | undefined]> {
  const found = await loadTasks(conn, inArray(tasks.id, [request.taskId, request.holderTaskId]))
  return [found.find((t) => t.id === request.taskId), found.find((t) => t.id === request.holderTaskId)]
}

/** Closes a request on its own: cancelled, nobody decided. Both cards get a history line. */
export async function cancelHotRequest(
  conn: Conn,
  log: EventLog,
  request: HotRequest,
  pair: [Task | undefined, Task | undefined],
  reason: string,
  by: 'requester' | 'system',
): Promise<void> {
  await conn
    .update(hotRequests)
    .set({ state: 'cancelled', decidedAt: new Date(), decidedBy: null })
    .where(and(eq(hotRequests.id, request.id), eq(hotRequests.state, 'pending')))
  for (const task of pair) {
    if (task) await log.record(task, 'hot_request_cancelled', { requestId: request.id, by, reason })
  }
}

/**
 * Call after a task changed (done, priority, responsible, declined): every open request that mentions it
 * and no longer holds is cancelled in the same transaction.
 */
export async function closeStaleHotRequests(conn: Conn, log: EventLog, taskId: string): Promise<void> {
  for (const request of await pendingHotRequestsOf(conn, taskId)) {
    const pair = await loadPair(conn, request)
    const reason = staleReason(...pair)
    if (reason) await cancelHotRequest(conn, log, request, pair, reason, 'system')
  }
}

export { loadPair as loadHotRequestTasks }
