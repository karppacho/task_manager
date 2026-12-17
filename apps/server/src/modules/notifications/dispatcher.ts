import { weeklyNoticeBodies } from '../rating/weekly-notices'
import { projectNotificationAuthors } from './task-attribution'
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import type { Config } from '../../config'
import type { Db } from '../../db/client'
import { notifications } from '../../db/schema'
import { liveHub } from '../chats/hub'
import { sendPushToUser } from '../push/service'
import { TelegramSender } from '../telegram/sender'
import { unreadCounts } from './service'
import { deliverPersonalReminderPushes } from '../task-reminders/delivery'

const BATCH = 50

export type NotifierLog = Pick<FastifyBaseLogger, 'warn' | 'error'>

/**
 * Delivery after the commit: the recipients' open tabs hear `notifications.changed`, and «Сразу» rows
 * go out as pushes. A row is claimed (delivered_at set) before its push is sent, so two runs never push
 * it twice; a push lost to a crash right after the claim stays in the feed.
 */
export class Notifier {
  private running: Promise<void> | null = null
  private again = false

  /** Telegram's own sender: woken together with the pushes, but a slow or silent Telegram never holds a push back. */
  readonly telegram: TelegramSender

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    readonly log?: NotifierLog,
    telegram?: TelegramSender,
  ) {
    this.telegram = telegram ?? new TelegramSender(db, config, log)
  }

  /** Call after the transaction that wrote notifications for these users has committed. */
  afterCommit(userIds: Iterable<string>): void {
    const ids = [...new Set(userIds)]
    if (ids.length === 0) return
    liveHub.publish(ids, { type: 'notifications.changed' })
    void this.kick()
    void this.telegram.kick()
  }

  /** Pushes everything owed; a kick during a run makes it go round once more. Resolves when done. */
  kick(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      try {
        do {
          this.again = false
          while ((await this.deliverPending()) === BATCH);
          while ((await deliverPersonalReminderPushes(this.db, this.config, this.log)) === 25);
        } while (this.again)
      } catch (error) {
        this.log?.error({ err: error }, 'push delivery failed')
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  /** Claims up to BATCH undelivered «Сразу» rows and pushes them; returns how many were claimed. */
  async deliverPending(): Promise<number> {
    const owed = this.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(isNull(notifications.deliveredAt), eq(notifications.pushMode, 'instant'), ne(notifications.event, 'personal_reminder')))
      .orderBy(asc(notifications.createdAt))
      .limit(BATCH)
      .for('update', { skipLocked: true })
    const claimed = await this.db
      .update(notifications)
      .set({ deliveredAt: sql`now()` })
      .where(inArray(notifications.id, owed))
      .returning({ userId: notifications.userId, taskId: notifications.taskId, payload: notifications.payload })
    if (claimed.length === 0) return 0

    const unread = await unreadCounts(this.db, [...new Set(claimed.map((row) => row.userId))])
    const weeklyBody = await weeklyNoticeBodies(this.db, claimed)
    for (const { userId, payload } of await projectNotificationAuthors(this.db, claimed)) {
      const body = weeklyBody(userId, payload)
      if (body === null) continue
      await sendPushToUser(
        this.db,
        this.config,
        userId,
        {
          title: String(payload.title ?? 'Task manager'),
          body: body ?? String(payload.body ?? ''),
          url: typeof payload.url === 'string' ? payload.url : '/',
          badge: unread.get(userId) ?? 0,
        },
        { log: this.log },
      )
    }
    return claimed.length
  }
}
