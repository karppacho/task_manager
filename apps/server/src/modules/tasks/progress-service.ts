import { moscowParts, responsibleIdsOf, type Actor, type TaskProgressResponse, type UpdateTaskProgressInput } from '@task-manager/shared/model'
import { desc, eq } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { taskProgressEntries, taskProgressModes } from '../../db/schema'
import { apiError } from '../../http/errors'
import { assertLiveMcpCredential, type McpCredential } from '../../mcp/credential'
import { recordMcpExecution } from '../../mcp/execution'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { isUuid, keepVisible, loadFamily, lockTaskFamily, type Conn } from './repository'

interface ProgressAccess {
  active: boolean
  setMode: boolean
  record: boolean
}

function progressTaskId(taskId: string): string {
  if (!isUuid(taskId)) throw apiError(404, 'not_found')
  return taskId.toLowerCase()
}

async function loadProgressAccess(conn: Conn, actor: Actor, taskId: string): Promise<ProgressAccess> {
  const family = await loadFamily(conn, taskId)
  if (!family.length) throw apiError(404, 'not_found')
  const org = await loadOrg(conn)
  const task = keepVisible(actor, family, org, false).find(item => item.id === taskId)
  if (!task) throw apiError(404, 'not_found')

  const responsible = responsibleIdsOf(task).includes(actor.id)
  const currentActor = org.isActive(actor.id)
  return {
    active: (task.status === 'new' || task.status === 'in_progress') && !task.cancelled && !task.declinedAt,
    setMode: currentActor && (responsible || task.authorId === actor.id),
    record: currentActor && responsible,
  }
}

async function progressEnabled(conn: Conn, taskId: string): Promise<boolean> {
  const [mode] = await conn.select({ enabled: taskProgressModes.enabled }).from(taskProgressModes)
    .where(eq(taskProgressModes.taskId, taskId))
  return mode?.enabled ?? false
}

async function progressResponse(conn: Conn, taskId: string, today: string, enabled: boolean, access: ProgressAccess): Promise<TaskProgressResponse> {
  const entries = await conn.select().from(taskProgressEntries).where(eq(taskProgressEntries.taskId, taskId))
    .orderBy(desc(taskProgressEntries.date))
  return {
    enabled,
    today,
    canSetMode: access.active && access.setMode,
    canRecord: access.active && access.record && enabled,
    history: entries.map(({ date, percent, recordedBy, recordedAt }) => ({ date, percent, recordedBy, recordedAt: recordedAt.toISOString() })),
  }
}

export async function getTaskProgress(db: Db, actor: Actor, taskId: string, now: Date): Promise<TaskProgressResponse> {
  const id = progressTaskId(taskId)
  return db.transaction(async tx => {
    // A read-only snapshot can refresh the rights but cannot lock the browser session row.
    const viewer = await currentActor(tx, { id: actor.id })
    const access = await loadProgressAccess(tx, viewer, id)
    return progressResponse(tx, id, moscowParts(now).date, await progressEnabled(tx, id), access)
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

export async function updateTaskProgress(db: Db, actor: Actor, taskId: string, input: UpdateTaskProgressInput, now: Date, credential?: McpCredential): Promise<TaskProgressResponse> {
  const id = progressTaskId(taskId)
  const { date } = moscowParts(now)
  return db.transaction(async tx => {
    // Share the lock order with task writers so the permissions, task status and mode are checked after pending changes.
    await lockStructure(tx, 'read')
    const viewer = await currentActor(tx, actor)
    if (credential) await assertLiveMcpCredential(tx, viewer.id, credential)
    await lockTaskFamily(tx, id)
    const access = await loadProgressAccess(tx, viewer, id)
    if (('enabled' in input && !access.setMode) || ('percent' in input && !access.record)) throw apiError(403, 'forbidden')
    if (!access.active) throw apiError(409, 'conflict', { message: 'Указывать прогресс можно только в активной задаче' })

    let enabled = await progressEnabled(tx, id)
    if ('enabled' in input && input.enabled !== enabled) {
      enabled = input.enabled
      await tx.insert(taskProgressModes).values({ taskId: id, enabled, changedAt: now }).onConflictDoUpdate({
        target: taskProgressModes.taskId,
        set: { enabled, changedAt: now },
      })
    }
    if ('percent' in input) {
      if (!enabled) throw apiError(409, 'conflict', { message: 'Включите поэтапный прогресс задачи' })
      const progress = { percent: input.percent, recordedBy: actor.id, recordedAt: now }
      await tx.insert(taskProgressEntries).values({ taskId: id, date, ...progress }).onConflictDoUpdate({
        target: [taskProgressEntries.taskId, taskProgressEntries.date],
        set: progress,
      })
    }
    await recordMcpExecution(tx, [id])
    return progressResponse(tx, id, date, enabled, access)
  })
}
