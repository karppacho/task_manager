import { and, asc, eq, lte, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { notifications, pushSubscriptions, taskReminderPushes, taskReminders } from '../../db/schema'
import { insertNotifications } from '../notifications/service'
import { lockStructure } from '../org/locks'
import { lockTaskFamily } from '../tasks/repository'
import { publishRemindersChanged, reminderEligible } from './lifecycle'

/** Independent transactions keep this phase out of the deadline scheduler's retained task locks. */
export async function triggerTaskReminders(db: Db, now: Date): Promise<string[]> {
  const candidates = await db.select({ id: taskReminders.id, taskId: taskReminders.taskId }).from(taskReminders)
    .where(and(eq(taskReminders.state, 'pending'), lte(taskReminders.remindAt, now)))
    .orderBy(asc(taskReminders.remindAt), asc(taskReminders.id)).limit(100)
  const notified = new Set<string>()
  const changed = new Set<string>()
  for (const candidate of candidates) {
    try {
      const outcome = await db.transaction(async tx => {
        await lockStructure(tx, 'read')
        await tx.execute(sql`set local lock_timeout = '100ms'`)
        await lockTaskFamily(tx, candidate.taskId, { noWait: true })
        const [row] = await tx.select({ reminder: taskReminders, eligible: reminderEligible() }).from(taskReminders)
          .where(and(eq(taskReminders.id, candidate.id), eq(taskReminders.state, 'pending'), lte(taskReminders.remindAt, now)))
          .for('update', { skipLocked: true })
        if (!row) return null
        const reminder = row.reminder
        if (!row.eligible) {
          await tx.update(taskReminders).set({ state: 'cancelled', cancelledReason: 'no_longer_applicable', deliveryCancelledAt: now, updatedAt: sql`clock_timestamp()` }).where(eq(taskReminders.id, reminder.id))
          return { userId: reminder.userId, notified: false }
        }
        const task = await tx.execute<{ title: string }>(sql`SELECT title FROM tasks WHERE id=${reminder.taskId}`)
        const title = task.rows[0]!.title
        const key = `personal-reminder:${reminder.id}`
        const recipients = await insertNotifications(tx, [{
          userId: reminder.userId, taskId: reminder.taskId, kind: 'personal_reminder',
          title: 'Личное напоминание', body: `«${title}»${reminder.comment ? `\n${reminder.comment}` : ''}`,
          dedupeKey: key, meta: { reminderId: reminder.id, remindAt: reminder.remindAt.toISOString() },
        }])
        const [notification] = await tx.select().from(notifications).where(and(eq(notifications.userId, reminder.userId), eq(notifications.dedupeKey, key)))
        if (!notification) throw new Error('Personal reminder notification was not persisted')
        const subscriptions = await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, reminder.userId))
        if (notification.pushMode === 'instant' && subscriptions.length) {
          await tx.insert(taskReminderPushes).values(subscriptions.map(sub => ({ reminderId: reminder.id, notificationId: notification.id, subscriptionId: sub.id, retryAt: now, createdAt: now }))).onConflictDoNothing()
        } else {
          await tx.update(notifications).set({ deliveredAt: now }).where(eq(notifications.id, notification.id))
        }
        await tx.update(taskReminders).set({ state: 'triggered', firedAt: now,
          updatedAt: sql`greatest(clock_timestamp(),${taskReminders.updatedAt} + interval '1 millisecond')`,
        }).where(eq(taskReminders.id, reminder.id))
        return { userId: reminder.userId, notified: recipients.length > 0 }
      })
      if (outcome) { changed.add(outcome.userId); if (outcome.notified) notified.add(outcome.userId) }
    } catch (error) {
      const pg = error as { code?: string; cause?: { code?: string } }
      if (!['55P03', '40P01'].includes(pg.cause?.code ?? pg.code ?? '')) throw error
      // A busy parent/child is retried on the next tick after the whole transaction rolled back.
    }
  }
  publishRemindersChanged(changed)
  return [...notified]
}

/** Complete the transport's aggregate marker, also after a subscription was revoked (ON DELETE CASCADE). */
export async function settleReminderNotifications(db: Db): Promise<void> {
  await db.update(notifications).set({ deliveredAt: sql`clock_timestamp()` }).where(and(
    eq(notifications.event, 'personal_reminder'), sql`${notifications.deliveredAt} IS NULL`,
    sql`NOT EXISTS (SELECT 1 FROM task_reminder_pushes p WHERE p.notification_id=${notifications.id} AND p.state IN ('queued','sending'))`,
  ))
}
