import { DIGEST_TIME, REMINDER_TIME, moscowParts, reminderOffsets, workdaysBefore, type Task } from '@task-manager/shared/model'
import { and, eq, gt, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm'
import type { Config } from '../../config'
import type { Db } from '../../db/client'
import { notifications, taskEvents, tasks } from '../../db/schema'
import { createStorage, type FileStorage } from '../../storage'
import { sweepUnsentChatFiles } from '../attachments/message-files'
import { drainFileCleanup } from '../attachments/cleanup'
import { lockStructure } from '../org/locks'
import { ChatService } from '../chats/service'
import { openPoll } from '../rating/poll'
import { isTopFiveTime, postTopFive } from '../rating/topfive'
import { sendPushToUser } from '../push/service'
import { EventLog } from '../tasks/events'
import { loadBareTasks, loadTasks, type Conn } from '../tasks/repository'
import type { Notifier, NotifierLog } from './dispatcher'
import { overdueAt } from './deadline'
import { composeText, describeEvent } from './format'
import { recipientsFor } from './recipients'
import { insertNotifications, unreadCounts, type NotificationDraft } from './service'
import { triggerTaskReminders } from '../task-reminders/scheduler'
import { sendDueManagerSummaries } from '../manager-summaries/scheduler'
import { sendDueDailyReportReminders } from '../daily-reports/scheduler'

const TICK_MS = 60_000
/** pg advisory lock: one server process runs reminders and overdue checks at a time. */
const LOCK_KEY = 7_305_001
/** Overdue notices are not sent for deadlines older than this (first start, long downtime). */
const OVERDUE_LOOKBACK_DAYS = 7
/** How far ahead reminders look: 5 working days span up to 18 calendar days over the New Year holidays. */
const REMINDER_HORIZON_DAYS = 31
const DAY_MS = 86_400_000

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
/** Moscow wall-clock date and HH:MM as an instant (UTC+3 all year). */
const moscowInstant = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+03:00`)

export { overdueAt }

/** The latest digest moment (18:00 Moscow) not after `now`. */
export function lastDigestAt(now: Date): Date {
  const { date } = moscowParts(now)
  const today = moscowInstant(date, DIGEST_TIME)
  return today <= now ? today : moscowInstant(addDays(date, -1), DIGEST_TIME)
}

// «За день: 3 новые задачи, 2 задачи завершены, 1 перенос срока»: forms for 1, 2–4, 5+.
const DIGEST_PHRASES: Record<string, [string, string, string]> = {
  task_created: ['новая задача', 'новые задачи', 'новых задач'],
  task_completed: ['задача завершена', 'задачи завершены', 'задач завершено'],
  task_cancelled: ['задача отменена', 'задачи отменены', 'задач отменено'],
  task_reopened: ['возврат в работу', 'возврата в работу', 'возвратов в работу'],
  due_changed: ['перенос срока', 'переноса срока', 'переносов срока'],
  due_change_requested: ['запрос переноса', 'запроса переноса', 'запросов переноса'],
  task_declined: ['отказ от задачи', 'отказа от задач', 'отказов от задач'],
  mention: ['упоминание', 'упоминания', 'упоминаний'],
  chat_message: ['сообщение в чатах', 'сообщения в чатах', 'сообщений в чатах'],
  hot_requested: ['просьба о «Горит»', 'просьбы о «Горит»', 'просьб о «Горит»'],
  hot_request_decided: ['ответ о «Горит»', 'ответа о «Горит»', 'ответов о «Горит»'],
  colleague_poll: ['опрос коллег', 'опроса коллег', 'опросов коллег'],
}
const OTHER_PHRASE: [string, string, string] = ['другое событие', 'других события', 'других событий']

function plural(n: number, [one, few, many]: [string, string, string]): string {
  const tens = n % 100
  const units = n % 10
  if (tens >= 11 && tens <= 14) return `${n} ${many}`
  if (units === 1) return `${n} ${one}`
  return units >= 2 && units <= 4 ? `${n} ${few}` : `${n} ${many}`
}

export function digestBody(events: string[]): string {
  const counts = new Map<string, number>()
  for (const event of events) {
    const key = event in DIGEST_PHRASES ? event : 'other'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const parts = [...counts].map(([key, n]) => plural(n, DIGEST_PHRASES[key] ?? OTHER_PHRASE))
  return `За день: ${parts.join(', ')}`
}

export interface SchedulerOptions {
  now?: () => Date
  log?: NotifierLog
}

/**
 * The minute ticker inside the server process: pushes still owed, due reminders at 09:00, overdue
 * notices, the 18:00 digest. Every step is idempotent (dedupe keys, claimed rows), so a missed
 * minute or a restart is caught up by the next tick.
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false
  private readonly now: () => Date
  private storage: FileStorage | null = null

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly notifier: Notifier,
    private readonly options: SchedulerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date())
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.safeTick(), TICK_MS)
    this.timer.unref()
    void this.safeTick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async tick(now = this.now()): Promise<void> {
    await this.notifier.kick()
    const chats = new ChatService(this.db, this.notifier)
    const result = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      const result = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${LOCK_KEY}) as locked`)
      if (!result.rows[0]?.locked) return { notified: [], cards: [] }
      // The poll first: a missed minute is caught up, but never after the top five of the same week.
      const poll = await openPoll(tx, now, chats)
      const topFive = isTopFiveTime(now) ? await postTopFive(tx, now, chats) : undefined
      // Reminder locks are acquired with SKIP LOCKED and remain until commit. Do not run another
      // task-locking phase afterwards: a parent writer may already be waiting on a reminder child.
      const overdue = await this.overdue(tx, now)
      const reminders = await this.reminders(tx, now)
      return {
        notified: [...overdue, ...poll.notified, ...(topFive?.notified ?? []), ...reminders],
        cards: [...(poll.card ? [poll.card] : []), ...(topFive?.cards ?? [])],
      }
    })
    await chats.publishSystem(result.cards)
    const personal = await triggerTaskReminders(this.db, now)
    this.notifier.afterCommit([...result.notified, ...personal])
    await this.notifier.kick()
    try {
      await sendDueDailyReportReminders(this.db, now)
    } catch (error) {
      this.options.log?.error({ err: error }, 'daily report reminder delivery failed')
    }
    await this.digest(now)
    try {
      await sendDueManagerSummaries(this.db, now)
    } catch (error) {
      this.options.log?.error({ err: error }, 'manager summary delivery failed')
    }
    await this.sweepFiles(now)
    // Last, and with its own timeouts: a Telegram that does not answer delays nothing above. It also retries what failed before.
    await this.notifier.telegram.kick()
    await this.telegramDigest(now)
  }

  /** «Сводкой в 18:00» in Telegram: a list of tasks with links for the notices made before the latest 18:00, one message per person. */
  async telegramDigest(now: Date): Promise<void> {
    await this.notifier.telegram.digest(now, lastDigestAt(now))
  }

  /** Chat files uploaded but never sent; a failure waits for the next tick. */
  private async sweepFiles(now: Date): Promise<void> {
    try {
      this.storage ??= createStorage(this.config)
      await drainFileCleanup(this.db, this.storage, now)
      await sweepUnsentChatFiles(this.db, this.storage, now)
    } catch (error) {
      this.options.log?.warn({ err: error }, 'unsent chat files sweep failed')
    }
  }

  private async safeTick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      await this.tick()
    } catch (error) {
      this.options.log?.error({ err: error }, 'notification tick failed')
    } finally {
      this.busy = false
    }
  }

  /**
   * From 09:00 Moscow on the reminder day (shared reminderOffsets: a week and a working day ahead).
   * Tasks created after 09:00 that day are skipped: their people were just told about them.
   */
  private async reminders(tx: Conn, now: Date): Promise<string[]> {
    const { date: today, time } = moscowParts(now)
    if (time < REMINDER_TIME) return []
    const since = moscowInstant(today, REMINDER_TIME)
    const eligible = and(inArray(tasks.status, ['new', 'in_progress']), isNull(tasks.declinedAt), gt(tasks.dueDate, today), lte(tasks.dueDate, addDays(today, REMINDER_HORIZON_DAYS)), lt(tasks.createdAt, since))
    const open = await loadTasks(tx, eligible)
    const drafts: NotificationDraft[] = []
    for (const candidate of open) {
      const isReminderDay = reminderOffsets.beforeDays.some(({ days, workingDaysOnly }) =>
        (workingDaysOnly ? workdaysBefore(candidate.dueDate, days) : addDays(candidate.dueDate, -days)) === today)
      if (!isReminderDay) continue
      // The tick already holds structure READ. Never wait while retaining other candidates' locks:
      // parent cascades and cross-task changes may lock these tasks in a different order.
      const locked = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, candidate.id)).for('update', { skipLocked: true })
      if (locked.length === 0) continue // Busy tasks are retried by the next tick; no stale observer draft is written.
      const [task] = await loadBareTasks(tx, and(eq(tasks.id, candidate.id), eligible))
      if (!task) continue
      for (const { days, workingDaysOnly } of reminderOffsets.beforeDays) {
        const day = workingDaysOnly ? workdaysBefore(task.dueDate, days) : addDays(task.dueDate, -days)
        if (day !== today) continue
        const payload = { workdays: days, tomorrow: addDays(today, 1) === task.dueDate }
        for (const { userId, kind } of recipientsFor({ type: 'due_reminder', payload, task, actor: null, ownerId: null, concernsDirector: false })) {
          const line = describeEvent({ type: 'due_reminder', payload, task, recipientId: userId, name: () => '' })
          drafts.push({
            userId,
            kind,
            taskId: task.id,
            ...composeText([line], task.title, null),
            dedupeKey: `reminder:${task.id}:${days}wd:${task.dueDate}`,
            meta: { event: 'due_reminder', workdays: days },
          })
        }
      }
    }
    return insertNotifications(tx, drafts)
  }

  /** Open tasks past their deadline: a task_overdue event in the history, once per deadline. */
  private async overdue(tx: Conn, now: Date): Promise<string[]> {
    const { date: today } = moscowParts(now)
    const eligible = and(inArray(tasks.status, ['new', 'in_progress']), isNull(tasks.declinedAt),
      gte(tasks.dueDate, addDays(today, -OVERDUE_LOOKBACK_DAYS - 1)), lte(tasks.dueDate, today))
    const candidates = await loadTasks(
      tx,
      eligible,
    )
    const oldest = now.getTime() - OVERDUE_LOOKBACK_DAYS * DAY_MS
    const due = candidates.filter((task) => {
      const at = overdueAt(task).getTime()
      return at < now.getTime() && at > oldest
    })
    if (due.length === 0) return []

    const keyOf = (task: Task) => `${task.dueDate} ${task.dueTime ?? ''}`.trim()
    const seen = await tx
      .select({ taskId: taskEvents.taskId, key: sql<string>`${taskEvents.payload}->>'key'` })
      .from(taskEvents)
      .where(and(eq(taskEvents.type, 'task_overdue'), inArray(taskEvents.taskId, due.map((task) => task.id))))
    const done = new Set(seen.map((row) => `${row.taskId}|${row.key}`))

    const log = new EventLog(tx, null)
    for (const candidate of due) {
      // Do not wait for a family writer while keeping another task's lifecycle lock.
      const locked = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, candidate.id)).for('update', { skipLocked: true })
      if (locked.length === 0) continue
      const [task] = await loadBareTasks(tx, and(eq(tasks.id, candidate.id), eligible))
      if (!task) continue
      const at = overdueAt(task).getTime()
      if (at >= now.getTime() || at <= oldest || done.has(`${task.id}|${keyOf(task)}`)) continue
      await log.record(task, 'task_overdue', { key: keyOf(task), dueDate: task.dueDate, dueTime: task.dueTime })
    }
    await log.flush()
    return [...log.notified]
  }

  /** «Сводкой в 18:00» rows made before the latest 18:00: one push per person, then they count as delivered. */
  private async digest(now: Date): Promise<void> {
    const claimed = await this.db
      .update(notifications)
      .set({ deliveredAt: sql`now()` })
      .where(
        and(isNull(notifications.deliveredAt), eq(notifications.pushMode, 'digest'), lt(notifications.createdAt, lastDigestAt(now))),
      )
      .returning({ userId: notifications.userId, payload: notifications.payload })
    if (claimed.length === 0) return

    const byUser = new Map<string, string[]>()
    for (const { userId, payload } of claimed) {
      byUser.set(userId, [...(byUser.get(userId) ?? []), String(payload.event ?? 'other')])
    }
    const unread = await unreadCounts(this.db, [...byUser.keys()])
    for (const [userId, events] of byUser) {
      await sendPushToUser(
        this.db,
        this.config,
        userId,
        { title: 'Сводка за день', body: digestBody(events), url: '/?notifications=1', badge: unread.get(userId) ?? 0 },
        { urgency: 'normal', log: this.options.log },
      )
    }
  }
}
