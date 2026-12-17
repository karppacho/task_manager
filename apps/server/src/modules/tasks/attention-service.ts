import {
  TaskAttentionAckInput, TaskAttentionPageQuery,
  type Actor, type TaskAttentionAckResponse, type TaskAttentionDto, type TaskAttentionPage, type TaskAttentionSummary,
} from '@task-manager/shared/model'
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { taskAttention, taskEvents, tasks, type TaskEvent } from '../../db/schema'
import { apiError } from '../../http/errors'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { publishAttentionChanged } from './attention'
import { tasksByIds } from './archive'
import { toEventDto } from './mapping'
import { isUuid, type Conn } from './repository'
import { TaskService } from './service'

const notFound = () => apiError(404, 'not_found', { message: 'Задача не найдена' })
const CURSOR = sql<string>`to_char(${taskEvents.at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || ${taskEvents.id}`
const CONTENTION_BACKOFF_MS = [5, 10, 20, 30, 40] as const

function lockUnavailable(error: unknown): boolean {
  const pg = error as { code?: string; cause?: { code?: string } }
  return (pg.cause?.code ?? pg.code) === '55P03'
}

/** Task attention has its own read and ACK paths: neither notifications nor the first responsible view are changed. */
export class TaskAttentionService {
  private readonly taskService: TaskService

  constructor(private readonly db: Db) {
    this.taskService = new TaskService(db)
  }

  async page(actor: Actor, input: TaskAttentionPageQuery = {}, taskId?: string): Promise<TaskAttentionPage> {
    const query = TaskAttentionPageQuery.parse(input)
    if (taskId !== undefined && !isUuid(taskId)) throw notFound()
    return this.read(actor, async (tx, fresh) => {
      const ids = await this.visibleTaskIds(tx, fresh, taskId)
      if (ids.length === 0) return { items: [], nextCursor: null }
      const [at, id] = query.before?.split('|') ?? []
      const limit = query.limit ?? 100
      const rows = await tx.select({ event: taskEvents, cursor: CURSOR }).from(taskAttention)
        .innerJoin(taskEvents, eq(taskEvents.id, taskAttention.eventId))
        .where(and(this.ownedUnseen(fresh), inArray(taskEvents.taskId, ids),
          at && id ? sql`(${taskEvents.at}, ${taskEvents.id}) < (${at}::timestamptz, ${id}::uuid)` : undefined))
        .orderBy(desc(taskEvents.at), desc(taskEvents.id)).limit(limit + 1)
      const page = rows.slice(0, limit)
      return {
        items: await this.project(tx, fresh, page.map(({ event }) => event)),
        nextCursor: rows.length > limit ? page.at(-1)!.cursor : null,
      }
    })
  }

  async summary(actor: Actor): Promise<TaskAttentionSummary> {
    return this.read(actor, async (tx, fresh) => {
      const ids = await this.visibleTaskIds(tx, fresh)
      if (ids.length === 0) return { tasks: [] }
      // The count is evaluated over every unseen event before DISTINCT ON chooses the newest one per task.
      const rows = await tx.selectDistinctOn([taskEvents.taskId], {
        event: taskEvents,
        unseenCount: sql<number>`count(*) over (partition by ${taskEvents.taskId})`.mapWith(Number),
      }).from(taskAttention).innerJoin(taskEvents, eq(taskEvents.id, taskAttention.eventId))
        .where(and(this.ownedUnseen(fresh), inArray(taskEvents.taskId, ids)))
        .orderBy(taskEvents.taskId, desc(taskEvents.at), desc(taskEvents.id))
      const latest = new Map((await this.project(tx, fresh, rows.map(({ event }) => event))).map((event) => [event.taskId, event]))
      return { tasks: rows.map(({ event, unseenCount }) => ({ taskId: event.taskId, unseenCount, latest: latest.get(event.taskId)! })) }
    })
  }

  async acknowledge(actor: Actor, input: TaskAttentionAckInput): Promise<TaskAttentionAckResponse> {
    const { eventIds } = TaskAttentionAckInput.parse(input)
    const result = await this.read(actor, async (tx, fresh) => {
      const requested = [...new Set(eventIds)]
      const ids = await this.visibleTaskIds(tx, fresh, undefined, requested)
      if (ids.length === 0) return { eventIds: [] }
      const allowed = tx.select({ id: taskEvents.id }).from(taskEvents).where(inArray(taskEvents.taskId, ids))
      const changed = await tx.update(taskAttention).set({ seenAt: sql`clock_timestamp()` })
        .where(and(this.ownedUnseen(fresh), inArray(taskAttention.eventId, requested), inArray(taskAttention.eventId, allowed)))
        .returning({ id: taskAttention.eventId })
      const changedIds = new Set(changed.map(({ id }) => id))
      return { eventIds: requested.filter((id) => changedIds.has(id)) }
    })
    if (result.eventIds.length) publishAttentionChanged([actor.id])
    return result
  }

  private ownedUnseen(actor: Actor): SQL {
    return and(eq(taskAttention.userId, actor.id), isNull(taskAttention.seenAt))!
  }

  private async read<T>(actor: Actor, action: (tx: Conn, fresh: Actor) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          await lockStructure(tx, 'read')
          return action(tx, await currentActor(tx, actor))
        })
      } catch (error) {
        if (!lockUnavailable(error)) throw error
        // The whole transaction has rolled back, including its locks and any ACK. Never wait for a task while holding another:
        // task writers may lock B then A (replaceHot), whereas a global attention read visits A then B.
        const delay = CONTENTION_BACKOFF_MS[attempt]
        if (delay === undefined) throw apiError(409, 'conflict', { message: 'Задачи сейчас изменяются. Повторите чтение или подтверждение событий' })
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  private async visibleTaskIds(conn: Conn, actor: Actor, taskId?: string, eventIds?: string[]): Promise<string[]> {
    const candidates = await conn.selectDistinct({ taskId: taskEvents.taskId }).from(taskAttention)
      .innerJoin(taskEvents, eq(taskEvents.id, taskAttention.eventId))
      .where(and(this.ownedUnseen(actor), taskId ? eq(taskEvents.taskId, taskId) : undefined,
        eventIds ? inArray(taskAttention.eventId, eventIds) : undefined))
    const wanted = [...new Set([...candidates.map((row) => row.taskId), ...(taskId ? [taskId] : [])])]
    if (wanted.length === 0) return []
    const roots = await conn.selectDistinct({ id: sql<string>`coalesce(${tasks.parentId}, ${tasks.id})` })
      .from(tasks).where(inArray(tasks.id, wanted))
    const rootIds = roots.map(({ id }) => id)
    if (rootIds.length) {
      await conn.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, rootIds))
        .orderBy(tasks.id).for('share', { noWait: true })
      // Read children afresh AFTER locking roots. insertTask locks the parent before inserting: a child committed before our root
      // lock is included here, and a concurrent creator is blocked by our root lock. Parent/child participation can both grant canSee.
      await conn.select({ id: tasks.id }).from(tasks).where(or(inArray(tasks.id, rootIds), inArray(tasks.parentId, rootIds)))
        .orderBy(tasks.id).for('share', { noWait: true })
    }
    const visible = await tasksByIds(conn, actor, await loadOrg(conn), wanted)
    const requested = new Set(wanted)
    const ids = visible.filter((task) => requested.has(task.id)).map((task) => task.id)
    if (taskId && !ids.includes(taskId)) throw notFound()
    return ids
  }

  private async project(conn: Conn, actor: Actor, events: TaskEvent[]): Promise<TaskAttentionDto[]> {
    const byTask = new Map<string, TaskEvent[]>()
    for (const event of events) byTask.set(event.taskId, [...(byTask.get(event.taskId) ?? []), event])
    const projected = new Map<string, TaskAttentionDto>()
    for (const [taskId, rows] of byTask) {
      const history = await this.taskService.projectHistory(actor, taskId, rows.map(toEventDto), conn)
      for (const event of history) projected.set(event.id, { ...event, taskId, seenAt: null })
    }
    return events.map((event) => projected.get(event.id)!)
  }
}
