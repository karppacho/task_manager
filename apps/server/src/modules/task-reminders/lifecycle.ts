import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { taskReminders, taskReminderPushes } from '../../db/schema'
import type { Conn } from '../tasks/repository'
import { liveHub } from '../chats/hub'

/** Correlated to task_reminders. A locked task protects its final executor set. */
export function reminderEligible(): SQL {
  return sql`EXISTS (SELECT 1 FROM tasks t JOIN users u ON u.id = ${taskReminders.userId}
    WHERE t.id = ${taskReminders.taskId} AND u.disabled_at IS NULL
      AND t.status IN ('new','in_progress') AND t.declined_at IS NULL
      AND (t.responsible_id = u.id OR EXISTS (SELECT 1 FROM task_additional_responsibles r WHERE r.task_id=t.id AND r.user_id=u.id) OR EXISTS
        (SELECT 1 FROM task_coexecutors c WHERE c.task_id = t.id AND c.user_id = u.id)))`
}

/** Called within the task mutation, after all participant changes, never during replace-all coexecutor writes. */
export async function cancelInvalidTaskReminders(conn: Conn, taskIds: readonly string[]): Promise<string[]> {
  if (!taskIds.length) return []
  return cancelWhere(conn, and(inArray(taskReminders.taskId, [...taskIds]), sql`NOT (${reminderEligible()})`)!)
}

export async function cancelUserReminders(conn: Conn, userId: string): Promise<string[]> {
  return cancelWhere(conn, eq(taskReminders.userId, userId))
}

async function cancelWhere(conn: Conn, condition: SQL): Promise<string[]> {
  const changed = await conn.update(taskReminders).set({
    state: sql`CASE WHEN ${taskReminders.state} = 'pending' THEN 'cancelled' ELSE ${taskReminders.state} END`,
    cancelledReason: 'no_longer_applicable',
    deliveryCancelledAt: sql`clock_timestamp()`,
    updatedAt: sql`greatest(clock_timestamp(),${taskReminders.updatedAt} + interval '1 millisecond')`,
  }).where(and(condition, isNull(taskReminders.deliveryCancelledAt), inArray(taskReminders.state, ['pending', 'triggered'])))
    .returning({ id: taskReminders.id, userId: taskReminders.userId })
  if (changed.length) await conn.update(taskReminderPushes).set({ state: 'skipped', finishedAt: sql`clock_timestamp()`, leaseUntil: null })
    .where(and(inArray(taskReminderPushes.reminderId, changed.map(row => row.id)), inArray(taskReminderPushes.state, ['queued', 'sending'])))
  return [...new Set(changed.map(row => row.userId))]
}

export function publishRemindersChanged(ids: Iterable<string>): void {
  const userIds = [...new Set(ids)]
  if (userIds.length) liveHub.publish(userIds, { type: 'task.reminders.changed' })
}
