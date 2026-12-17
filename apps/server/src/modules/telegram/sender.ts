import { weeklyNoticeBodies } from '../rating/weekly-notices'
import { projectNotificationAuthors } from '../notifications/task-attribution'
import { moscowParts, taskLink } from '@task-manager/shared/model'
import { and, asc, eq, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { telegramBot, type Config } from '../../config'
import type { Db } from '../../db/client'
import { notifications, tasks, telegramLinks, users } from '../../db/schema'
import { formatDue } from '../notifications/format'
import { checkApiUrl, createBotApi, TelegramApiError, type BotApi } from './client'
import { noticeMessage, renderSummary, TEST_TEXT, type SummaryEntry, type SummarySection } from './messages'

export type TelegramLog = Pick<FastifyBaseLogger, 'warn' | 'error'>

/** The most notices one run sends; the next kick or tick goes on. */
const RUN_GUARD = 500
const DIGEST_USERS = 200

/**
 * A claimed row carries `telegram_delivered_at` = claim time + 100 years + this lease. Far in the future it cannot be
 * mistaken for «handled» (a real mark is `now()`), and it still tells when the claim runs out. Longer than the
 * slowest send (a 10 s request, two 429 waits of up to 20 s).
 */
const LEASE_SQL = sql`date_trunc('milliseconds', now()) + interval '100 years' + interval '5 minutes'`

type Outcome = 'sent' | 'skipped' | 'none' | 'stop'

interface Claimed {
  id: string
  userId: string
  taskId: string | null
  payload: Record<string, unknown>
  /** The lease value this run wrote; every later update of the row is conditional on it still being there. */
  lease: Date
}

/** The titles and deadlines of the tasks the rows are about; a task deleted meanwhile is simply absent. */
async function taskInfo(db: Db, rows: Claimed[]) {
  const ids = [...new Set(rows.flatMap((row) => (row.taskId ? [row.taskId] : [])))]
  if (ids.length === 0) return new Map<string, { title: string; dueDate: string; dueTime: string | null }>()
  const found = await db.select({ id: tasks.id, title: tasks.title, dueDate: tasks.dueDate, dueTime: tasks.dueTime }).from(tasks).where(inArray(tasks.id, ids))
  return new Map(found.map((task) => [task.id, task]))
}

const textOf = (value: unknown, fallback: string) => (typeof value === 'string' && value.trim() ? value : fallback)

/**
 * Sends the notifications whose `telegram_delivered_at` is still null, beside the push Notifier but
 * never in its way.
 *
 * No row is locked while Telegram is called. A row is first *claimed* by one short UPDATE (`SKIP LOCKED` inside it)
 * that writes a lease into `telegram_delivered_at`: a time 100 years ahead plus five minutes, which no real mark can
 * look like. The message is sent with no transaction open; then another short UPDATE, conditional on the lease still
 * being the one we wrote, sets the real delivery time. A failure that will pass (no answer, 429, 5xx) puts the row back
 * to null, again conditionally. If the process dies in between, the lease simply runs out and the next run's
 * recovery turns the row back into null: it is not lost. A second sender never takes a claimed row, so it goes out once;
 * the one window left is a crash after Telegram's answer and before the mark: then that single message is sent again.
 */
export class TelegramSender {
  private running: Promise<void> | null = null
  private again = false
  private readonly api: BotApi | null
  private readonly publicUrl: string
  private readonly stopper = new AbortController()

  constructor(
    private readonly db: Db,
    config: Config,
    private readonly log?: TelegramLog,
    api?: BotApi | null,
  ) {
    const bot = telegramBot(config)
    const problem = bot && api === undefined ? checkApiUrl(config.TELEGRAM_API_URL, config.NODE_ENV) : null
    if (problem) log?.error({ problem }, 'telegram is off')
    this.api =
      api !== undefined
        ? api
        : bot && !problem
          ? createBotApi({ token: bot.token, baseUrl: config.TELEGRAM_API_URL, proxyUrl: config.TELEGRAM_PROXY_URL, signal: this.stopper.signal })
          : null
    this.publicUrl = config.PUBLIC_URL.replace(/\/+$/, '')
  }

  /** The Bot API client (the poller reads the bot's messages with it); null without the bot. */
  get client(): BotApi | null {
    return this.api
  }

  /** Shutdown: a wait for a 429 and requests in flight are cut short, no new run starts. */
  stop(): void {
    this.stopper.abort()
  }

  /** Sends every «Сразу» notice owed; a kick during a run makes it go round once more. Resolves when done. */
  kick(): Promise<void> {
    if (!this.api || this.stopper.signal.aborted) return Promise.resolve()
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      try {
        do {
          this.again = false
          await this.recoverAndExpire()
          for (let i = 0; i < RUN_GUARD; i += 1) {
            const outcome = await this.deliverOne()
            if (outcome === 'none' || outcome === 'stop') break
          }
        } while (this.again && !this.stopper.signal.aborted)
      } catch (error) {
        if (!this.stopper.signal.aborted) this.log?.error({ err: error }, 'telegram delivery failed')
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  /**
   * Claims that ran out (a crashed process) become owed again; then notices older than a day are not sent
   * (the server was down, the chat could not be reached) and only marked.
   */
  private async recoverAndExpire(): Promise<void> {
    await this.db
      .update(notifications)
      .set({ telegramDeliveredAt: null })
      .where(and(sql`${notifications.telegramDeliveredAt} > now() + interval '50 years'`, sql`${notifications.telegramDeliveredAt} <= now() + interval '100 years'`))
    await this.db
      .update(notifications)
      .set({ telegramDeliveredAt: sql`now()` })
      .where(and(isNull(notifications.telegramDeliveredAt), lt(notifications.createdAt, sql`now() - interval '24 hours'`)))
  }

  /** Where the person's messages go: the chat, unless they are gone or disabled (then nothing is sent, whatever the link says). */
  private async chatOf(userId: string): Promise<number | null> {
    const [row] = await this.db
      .select({ chatId: telegramLinks.chatId, disabledAt: users.disabledAt })
      .from(users)
      .leftJoin(telegramLinks, eq(telegramLinks.userId, users.id))
      .where(eq(users.id, userId))
    return row && row.disabledAt === null ? (row.chatId ?? null) : null
  }

  /** The conditional end of a claim: the real delivery time, or null to make the rows owed again. */
  private async settle(rows: Claimed[], value: 'done' | 'release'): Promise<void> {
    for (const row of rows) {
      await this.db
        .update(notifications)
        .set({ telegramDeliveredAt: value === 'done' ? sql`now()` : null })
        .where(and(eq(notifications.id, row.id), eq(notifications.telegramDeliveredAt, row.lease)))
    }
  }

  /** What a failed send means: 403 — the chat is closed to the bot, drop the link; 429/5xx/no answer — try later; other 4xx never works. */
  private async failed(userId: string, error: unknown): Promise<'skipped' | 'stop'> {
    if (!(error instanceof TelegramApiError)) throw error
    // The code and our own text (e.g. «did not answer: ETIMEDOUT»): Telegram's words, the token and the message stay out.
    this.log?.warn({ code: error.code, reason: error.message }, 'telegram send failed')
    if (error.blocked) {
      await this.db.delete(telegramLinks).where(eq(telegramLinks.userId, userId))
      return 'skipped'
    }
    return error.transient ? 'stop' : 'skipped'
  }

  /** The claim: one short statement; `SKIP LOCKED` only decides who gets which row, nothing stays locked afterwards. */
  private async claim(where: SQL | undefined, limit: number): Promise<Claimed[]> {
    const owed = this.db.select({ id: notifications.id }).from(notifications).where(where).orderBy(asc(notifications.createdAt)).limit(limit).for('update', { skipLocked: true })
    const rows = await this.db
      .update(notifications)
      .set({ telegramDeliveredAt: LEASE_SQL })
      .where(inArray(notifications.id, owed))
      .returning({ id: notifications.id, userId: notifications.userId, taskId: notifications.taskId, payload: notifications.payload, lease: notifications.telegramDeliveredAt, createdAt: notifications.createdAt })
    return (await projectNotificationAuthors(this.db, rows)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((row) => ({ ...row, lease: row.lease! }))
  }

  /** Claims the oldest owed «Сразу» notice, sends it with no lock held, marks it. */
  private async deliverOne(): Promise<Outcome> {
    const [row] = await this.claim(and(isNull(notifications.telegramDeliveredAt), eq(notifications.telegramMode, 'instant')), 1)
    if (!row) return 'none'
    try {
      const chatId = await this.chatOf(row.userId)
      // Unlinked or disabled since the row was made.
      if (chatId === null || !this.api) return await this.finish([row], 'skipped')

      const task = row.taskId ? (await taskInfo(this.db, [row])).get(row.taskId) : undefined
      const weeklyBody = (await weeklyNoticeBodies(this.db, [row]))(row.userId, row.payload)
      if (weeklyBody === null) return await this.finish([row], 'skipped')
      const text = noticeMessage({
        title: textOf(row.payload.title, 'Task manager'),
        taskTitle: task?.title ?? weeklyBody ?? null,
        due: task ? `срок ${formatDue(task)}` : null,
        url: row.taskId ? taskLink(this.publicUrl, row.taskId) : `${this.publicUrl}${textOf(row.payload.url, '/')}`,
      })
      try {
        await this.api.sendMessage(chatId, text)
      } catch (error) {
        return await this.finish([row], await this.failed(row.userId, error))
      }
      return await this.finish([row], 'sent')
    } catch (error) {
      // Not Telegram's doing (the database, a shutdown): give the row back, the run is over.
      await this.settle([row], 'release').catch(() => undefined)
      throw error
    }
  }

  private async finish(rows: Claimed[], outcome: Outcome): Promise<Outcome> {
    await this.settle(rows, outcome === 'stop' ? 'release' : 'done')
    return outcome
  }

  /**
   * «Сводкой в 18:00»: one message per person with the notices made before `since` (the latest 18:00), as a list
   * of tasks with links. Claimed, sent and marked like the single notices.
   */
  async digest(now: Date, since: Date): Promise<void> {
    if (!this.api || this.stopper.signal.aborted) return
    try {
      await this.recoverAndExpire()
      const owed = await this.db
        .selectDistinct({ userId: notifications.userId })
        .from(notifications)
        .where(and(isNull(notifications.telegramDeliveredAt), eq(notifications.telegramMode, 'digest'), lt(notifications.createdAt, since)))
        .limit(DIGEST_USERS)
      for (const { userId } of owed) {
        if ((await this.digestFor(userId, now, since)) === 'stop') break
      }
    } catch (error) {
      if (!this.stopper.signal.aborted) this.log?.error({ err: error }, 'telegram digest failed')
    }
  }

  private async digestFor(userId: string, now: Date, since: Date): Promise<Outcome> {
    const rows = await this.claim(
      and(eq(notifications.userId, userId), isNull(notifications.telegramDeliveredAt), eq(notifications.telegramMode, 'digest'), lt(notifications.createdAt, since)),
      1000,
    )
    if (rows.length === 0) return 'none'
    try {
      const chatId = await this.chatOf(userId)
      if (chatId === null || !this.api) return await this.finish(rows, 'skipped')

      const info = await taskInfo(this.db, rows)
      const weeklyBody = await weeklyNoticeBodies(this.db, rows)
      const groups: Record<'completed' | 'overdue' | 'other', SummaryEntry[]> = { completed: [], overdue: [], other: [] }
      for (const row of rows) {
        const task = row.taskId ? info.get(row.taskId) : undefined
        const body = weeklyBody(row.userId, row.payload)
        if (body === null) continue
        const group = row.payload.event === 'task_completed' ? 'completed' : row.payload.event === 'task_overdue' ? 'overdue' : 'other'
        groups[group].push({
          title: task?.title ?? textOf(row.payload.title, 'Уведомление'),
          note: task ? textOf(row.payload.title, '') : body ?? null,
          url: row.taskId ? taskLink(this.publicUrl, row.taskId) : `${this.publicUrl}${textOf(row.payload.url, '/')}`,
        })
      }
      if (!Object.values(groups).some(group => group.length)) return await this.finish(rows, 'skipped')
      const sections: SummarySection[] = [
        { heading: 'Завершено', entries: groups.completed },
        { heading: 'Просрочено', entries: groups.overdue },
        { heading: 'Другое', entries: groups.other },
      ]
      try {
        await this.api.sendMessage(chatId, renderSummary(`Сводка за день · ${formatDue({ dueDate: moscowParts(now).date, dueTime: null })}`, sections, 'html'))
      } catch (error) {
        return await this.finish(rows, await this.failed(userId, error))
      }
      return await this.finish(rows, 'sent')
    } catch (error) {
      await this.settle(rows, 'release').catch(() => undefined)
      throw error
    }
  }

  /** «Прислать тестовое»: false when no chat is linked. A dead chat (403) loses its link and the error goes on to the caller. */
  async sendTest(userId: string): Promise<boolean> {
    if (!this.api) return false
    const chatId = await this.chatOf(userId)
    if (chatId === null) return false
    try {
      await this.api.sendMessage(chatId, TEST_TEXT)
    } catch (error) {
      if (error instanceof TelegramApiError && error.blocked) await this.db.delete(telegramLinks).where(eq(telegramLinks.userId, userId))
      throw error
    }
    return true
  }
}
