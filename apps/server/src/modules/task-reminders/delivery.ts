import { and, asc, eq, lte, or, sql } from 'drizzle-orm'
import type { Config } from '../../config'
import type { Db } from '../../db/client'
import { notifications, pushSubscriptions, taskReminderPushes, taskReminders } from '../../db/schema'
import type { NotifierLog } from '../notifications/dispatcher'
import { lockStructure } from '../org/locks'
import { sendPushToSubscription, type PushPayload } from '../push/service'
import { lockTaskFamily } from '../tasks/repository'
import { reminderEligible } from './lifecycle'
import { settleReminderNotifications } from './scheduler'

const BATCH = 25
const MAX_ATTEMPTS = 6
const LEASE_MS = 120_000
const MAX_AGE_MS = 86_400_000

/** Bound escaped JSON bytes, leaving room for URLs, keys and Web Push encryption. Full text stays in the feed. */
function preview(value: unknown, bytes: number): string {
  let text = ''
  let length = 0
  for (const char of String(value ?? '')) {
    const size = Buffer.byteLength(JSON.stringify(char), 'utf8') - 2
    if (length + size > bytes - 3) return `${text}…`
    text += char
    length += size
  }
  return text
}

/** Claims are the send boundary: a completed cancellation before a claim always wins. */
export async function deliverPersonalReminderPushes(db: Db, config: Config, log?: NotifierLog, now = new Date()): Promise<number> {
  let processed = 0
  const due = or(and(eq(taskReminderPushes.state, 'queued'), lte(taskReminderPushes.retryAt, now)),
    and(eq(taskReminderPushes.state, 'sending'), lte(taskReminderPushes.leaseUntil, now)))
  const candidates = await db.select({ id: taskReminderPushes.id, taskId: taskReminders.taskId }).from(taskReminderPushes)
    .innerJoin(taskReminders, eq(taskReminders.id, taskReminderPushes.reminderId)).where(due)
    .orderBy(asc(taskReminderPushes.retryAt), asc(taskReminderPushes.id)).limit(BATCH)
  // Claim sequentially so devices of the same task do not contend with each other.
  // Then send five at a time, with no task/organization transaction held during network IO.
  for (let offset = 0; offset < candidates.length; offset += 5) {
    const sends: Array<() => Promise<void>> = []
    for (const candidate of candidates.slice(offset, offset + 5)) {
      let claimed
      try {
        claimed = await db.transaction(async tx => {
          await lockStructure(tx, 'read')
          await tx.execute(sql`set local lock_timeout = '100ms'`)
          await lockTaskFamily(tx, candidate.taskId, { noWait: true })
          const [delivery] = await tx.select().from(taskReminderPushes).where(and(eq(taskReminderPushes.id, candidate.id), due)).for('update', { skipLocked: true })
          if (!delivery) return null
          const [reminder] = await tx.select({ row: taskReminders, eligible: reminderEligible() }).from(taskReminders).where(eq(taskReminders.id, delivery.reminderId))
          const [sub] = await tx.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, delivery.subscriptionId))
          const expired = delivery.createdAt.getTime() + MAX_AGE_MS <= now.getTime() || delivery.attempts >= MAX_ATTEMPTS
          if (!reminder || !reminder.eligible || reminder.row.deliveryCancelledAt || !sub || sub.userId !== reminder.row.userId || expired) {
            await tx.update(taskReminderPushes).set({ state: 'skipped', finishedAt: now, leaseUntil: null }).where(eq(taskReminderPushes.id, delivery.id))
            return 'skipped' as const
          }
          const [notification] = await tx.select().from(notifications).where(eq(notifications.id, delivery.notificationId))
          if (!notification) return null
          const leaseUntil = new Date(now.getTime() + LEASE_MS)
          await tx.update(taskReminderPushes).set({ state: 'sending', attempts: delivery.attempts + 1, leaseUntil }).where(eq(taskReminderPushes.id, delivery.id))
          const payload: PushPayload = { title: preview(notification.payload.title, 500), body: preview(notification.payload.body, 2700),
            url: `/?task=${reminder.row.taskId}`, tag: `personal-reminder:${reminder.row.id}` }
          return { delivery, sub, payload, leaseUntil }
        })
      } catch (error) {
        const pg = error as { code?: string; cause?: { code?: string } }
        if (['55P03', '40P01'].includes(pg.cause?.code ?? pg.code ?? '')) continue
        throw error
      }
      if (!claimed) continue
      processed++
      if (claimed === 'skipped') continue
      const sending = claimed
      sends.push(async () => {
        const outcome = await sendPushToSubscription(db, config, sending.sub, sending.payload, { log })
        const attempts = sending.delivery.attempts + 1
        const retry = outcome === 'retry' && attempts < MAX_ATTEMPTS
        await db.update(taskReminderPushes).set({
          state: retry ? 'queued' : outcome === 'sent' ? 'sent' : 'skipped', leaseUntil: null,
          retryAt: new Date(now.getTime() + Math.min(3_600_000, 60_000 * 2 ** (attempts - 1))),
          finishedAt: retry ? null : new Date(),
        }).where(and(eq(taskReminderPushes.id, sending.delivery.id), eq(taskReminderPushes.state, 'sending'), eq(taskReminderPushes.leaseUntil, sending.leaseUntil)))
      })
    }
    await Promise.all(sends.map(send => send()))
  }
  await settleReminderNotifications(db)
  return processed
}
