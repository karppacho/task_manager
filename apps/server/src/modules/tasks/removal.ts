import { randomUUID } from 'node:crypto'
import { canRemoveTask, visibleAuthorId, type Actor, type Task, type TaskRemovalPreviewDto, type TaskRemovalReceiptDto } from '@task-manager/shared/model'
import { and, asc, eq, exists, inArray, or, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { attachments, chatReads, dailyReportDays, dailyReportOwnItems, hotRequests, messages, notifications, taskTombstones, tasks } from '../../db/schema'
import { apiError } from '../../http/errors'
import { redactReceipts } from '../../mcp/receipts'
import { currentActor } from '../admin/guards'
import { enqueueFileCleanup } from '../attachments/cleanup'
import { taskAudience } from '../chats/audience'
import { liveHub } from '../chats/hub'
import { publishTaskChanged } from '../chats/service'
import { publishDailyReportsChanged } from '../daily-reports/scheduler'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { fingerprint, previewToken, verifyPreview } from '../structure/preview'
import { contextFrom, isUuid, loadFamily, loadTasks, type Conn } from './repository'
import { canSee } from '@task-manager/shared/model'

const missing = () => apiError(404, 'not_found', { message: 'Задача недоступна' })
const kind = (id: string) => `task-removal:${id}`

async function composition(conn: Conn, id: string, actor: Actor) {
  if (!isUuid(id)) throw missing()
  const branch = await conn.execute<{ id: string }>(sql`WITH RECURSIVE branch AS (
    SELECT id FROM ${tasks} WHERE id=${id}::uuid UNION
    SELECT child.id FROM ${tasks} child INNER JOIN branch parent ON child.parent_id=parent.id
  ) SELECT id FROM branch ORDER BY id`)
  const ids = branch.rows.map((row) => row.id)
  if (!ids.length) throw missing()
  const rows = await loadTasks(conn, inArray(tasks.id, ids))
  const root = rows.find((task) => task.id === id)!
  const org = await loadOrg(conn)
  if (!canRemoveTask(actor, root, org)) throw apiError(403, 'forbidden', { message: 'Нет права на удаление задачи' })
  const foreign = rows.filter((task) => !canRemoveTask(actor, task, org))
  if (foreign.length) throw apiError(409, 'foreign_subtasks', { message: 'В наборе есть подзадачи, которые вы не можете удалить' })
  // New messages/files/checklist/history also make confirmation stale. Read marks/delivery changes do not.
  const source = await conn.execute(sql`SELECT
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM ${tasks} t WHERE id=ANY(${sql.param(ids)}::uuid[])) AS tasks,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM ${messages} m WHERE task_id=ANY(${sql.param(ids)}::uuid[])) AS messages,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM ${attachments} a WHERE task_id=ANY(${sql.param(ids)}::uuid[]) OR chat_key=ANY(${sql.param(ids)}::text[]) OR message_id IN
      (SELECT id FROM ${messages} WHERE task_id=ANY(${sql.param(ids)}::uuid[]))) AS files,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM checklist_items c WHERE task_id=ANY(${sql.param(ids)}::uuid[])) AS checklist,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM task_events e WHERE task_id=ANY(${sql.param(ids)}::uuid[])) AS events,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY task_id,user_id) FROM task_coexecutors c WHERE task_id=ANY(${sql.param(ids)}::uuid[])) AS coexecutors`)
  return { ids, rows: rows.map(task => ({ ...task, authorId: visibleAuthorId(task, actor.id, org) })), root, source: fingerprint([actor.id, actor.role, actor.isAdmin, actor.rights, rows.map(task => [task.id, task.responsibleIds, task.audienceOfficeIds, task.audienceUnitIds]), source.rows[0]]) }
}

async function redactDailyReports(tx: Conn, taskIds: string[]): Promise<string[]> {
  const removedTaskRefs = sql`entry->>'id' = ANY(${sql.param(taskIds)}::text[])`
  const removedOwnItemIds = tx.select({ id: dailyReportOwnItems.itemId }).from(dailyReportOwnItems)
    .where(and(eq(dailyReportOwnItems.dayId, dailyReportDays.id), inArray(dailyReportOwnItems.taskId, taskIds)))
  const affected = await tx.update(dailyReportDays).set({
    workedTasks: sql`COALESCE((SELECT jsonb_agg(entry ORDER BY position)
      FROM jsonb_array_elements(${dailyReportDays.workedTasks}) WITH ORDINALITY AS ref(entry, position)
      WHERE NOT (${removedTaskRefs})), '[]'::jsonb)`,
    ownItemIds: sql`ARRAY(SELECT item FROM unnest(${dailyReportDays.ownItemIds}) WITH ORDINALITY AS ref(item, position)
      WHERE item NOT IN (${removedOwnItemIds}) ORDER BY position)`,
  }).where(or(
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${dailyReportDays.workedTasks}) AS ref(entry) WHERE ${removedTaskRefs})`,
    exists(removedOwnItemIds),
  )).returning({ userId: dailyReportDays.userId })

  // Keep the item key, not its contents, to prevent a retried report from recreating the task.
  await tx.update(dailyReportOwnItems).set({ taskId: null, title: null, dueDate: null, status: null })
    .where(inArray(dailyReportOwnItems.taskId, taskIds))
  return [...new Set(affected.map(day => day.userId))]
}

export class TaskRemovalService {
  constructor(private readonly db: Db, private readonly cleanupQueued: () => void = () => {},
    private readonly warn: (error: unknown) => void = () => {}) {}

  async preview(actor: Actor, taskId: string): Promise<TaskRemovalPreviewDto> {
    taskId = taskId.toLowerCase()
    return this.db.transaction(async (tx) => {
      await lockStructure(tx, 'write')
      const me = await currentActor(tx, actor)
      const plan = await composition(tx, taskId, me)
      return { requestedTaskId: taskId, tasks: plan.rows.map(({ id, title, parentId, status, authorId }) => ({ id, title, parentId, status, authorId })),
        previewToken: previewToken(me.id, kind(taskId), plan.source, { taskId }) }
    })
  }

  async remove(actor: Actor, taskId: string, token: string): Promise<TaskRemovalReceiptDto> {
    if (!isUuid(taskId)) throw missing()
    taskId = taskId.toLowerCase()
    const goneBefore = new Map<string, string[]>()
    const remainingBefore = new Map<string, string[]>()
    let reportViewers: string[] = []
    let changed = false
    const receipt = await this.db.transaction(async (tx) => {
      // Rare permanent removal serializes all operational writers; never enters TaskService.run's shared transaction.
      await lockStructure(tx, 'write')
      const me = await currentActor(tx, actor)
      const [already] = await tx.select().from(taskTombstones).where(eq(taskTombstones.taskId, taskId))
      if (already) {
        if (already.removedBy !== me.id || already.requestedTaskId !== taskId || already.confirmationDigest !== fingerprint(token)) throw missing()
        const operation = await tx.select().from(taskTombstones).where(eq(taskTombstones.operationId, already.operationId)).orderBy(asc(taskTombstones.taskId))
        return { operationId: already.operationId, removedTaskIds: operation.map((row) => row.taskId), removedAt: already.removedAt.toISOString() }
      }
      const plan = await composition(tx, taskId, me)
      verifyPreview(token, me.id, kind(taskId), plan.source, { taskId })
      const family = await loadFamily(tx, taskId)
      const org = await loadOrg(tx)
      const byId = new Map(family.map((task) => [task.id, task]))
      const viewers = (task: Task) => {
        const ctx = contextFrom(task, byId, family.filter((child) => child.parentId === task.id), org)
        return liveHub.connected().filter((viewer) => canSee(viewer, task, ctx)).map((viewer) => viewer.id)
      }
      for (const task of family) (plan.ids.includes(task.id) ? goneBefore : remainingBefore).set(task.id, viewers(task))
      for (const task of plan.rows) if (!goneBefore.has(task.id)) {
        const audience = await taskAudience(tx, task.id)
        goneBefore.set(task.id, audience ? liveHub.connected().filter(audience.sees).map((viewer) => viewer.id) : [])
      }
      const linkedRequests = await tx.select({ id: hotRequests.id, taskId: hotRequests.taskId, holderTaskId: hotRequests.holderTaskId }).from(hotRequests)
        .where(or(inArray(hotRequests.holderTaskId, plan.ids), inArray(hotRequests.taskId, plan.ids)))
      const otherTasks = [...new Set(linkedRequests.flatMap((request) => [request.taskId, request.holderTaskId]))]
      for (const otherId of otherTasks) if (!plan.ids.includes(otherId) && !remainingBefore.has(otherId)) {
        const audience = await taskAudience(tx, otherId)
        if (audience) remainingBefore.set(otherId, liveHub.connected().filter(audience.sees).map((viewer) => viewer.id))
      }
      const messageIds = tx.select({ id: messages.id }).from(messages).where(inArray(messages.taskId, plan.ids))
      const files = await tx.select({ key: attachments.storageKey }).from(attachments).where(or(inArray(attachments.taskId, plan.ids), inArray(attachments.chatKey, plan.ids), inArray(attachments.messageId, messageIds)))
      await enqueueFileCleanup(tx, files.map((row) => row.key))
      if (linkedRequests.length) await tx.delete(notifications).where(inArray(notifications.dedupeKey,
        linkedRequests.flatMap((request) => [`hot_request:${request.id}`, `hot_decision:${request.id}`])))
      await redactReceipts(tx, plan.ids)
      reportViewers = await redactDailyReports(tx, plan.ids)
      await tx.delete(attachments).where(or(inArray(attachments.taskId, plan.ids), inArray(attachments.chatKey, plan.ids), inArray(attachments.messageId, messageIds)))
      await tx.delete(chatReads).where(inArray(chatReads.chatKey, plan.ids))
      const operationId = randomUUID(), removedAt = new Date()
      await tx.insert(taskTombstones).values(plan.ids.map((id) => ({ taskId: id, operationId, requestedTaskId: taskId,
        removedBy: me.id, removedAt, confirmationDigest: fingerprint(token) })))
      await tx.delete(tasks).where(inArray(tasks.id, plan.ids))
      changed = true
      return { operationId, removedTaskIds: plan.ids, removedAt: removedAt.toISOString() }
    })
    if (changed) {
      for (const [id, viewers] of goneBefore) liveHub.publish(viewers, { type: 'task.removed', taskId: id, permanent: true })
      for (const [id, viewers] of remainingBefore) await publishTaskChanged(this.db, id, { viewers }).catch(this.warn)
      if (reportViewers.length) publishDailyReportsChanged(reportViewers)
      liveHub.broadcast({ type: 'data.changed' })
      liveHub.broadcast({ type: 'notifications.changed' })
      this.cleanupQueued()
    }
    return receipt
  }
}
