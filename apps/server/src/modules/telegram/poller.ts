import type { FastifyBaseLogger } from 'fastify'
import type { Db } from '../../db/client'
import { TelegramApiError, type BotApi, type TelegramUpdate } from './client'
import { parseStart, redeemCode } from './link'
import { BAD_CODE_TEXT, HINT_TEXT, linkedText } from './messages'

export type PollerLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>

/** A stranger's chat gets a reply this rarely (hint or «код не подошёл»): the bot is not a free echo. */
const REPLY_EVERY_MS = 5 * 60_000
const REPLY_MEMORY = 1_000
const RETRY_FIRST_MS = 5_000
const RETRY_MAX_MS = 60_000
/** Polls failing in a row this long make the bot «without connection» in the card; a single break does not blink. */
const OFFLINE_AFTER_MS = 60_000

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
  })

/** What a failure looks like in the log. A TelegramApiError's text is ours (no token, no Telegram's words): it names the cause, e.g. ETIMEDOUT. */
const failure = (error: unknown) =>
  error instanceof TelegramApiError ? { code: error.code, reason: error.message } : { code: 'unexpected' }

/**
 * Reads the bot's messages by long polling (only in the process started with TELEGRAM_POLLING: Telegram answers
 * 409 to a second reader). The offset lives in memory: after a restart Telegram repeats what was not confirmed,
 * and a repeated `/start <code>` is harmless — the code is already spent. Only `/start <live code>` from a private
 * chat does anything; every other message gets a short hint. Failures go to the log without the token or any
 * message text, and the loop waits longer after each one.
 */
export class TelegramPoller {
  private abort: AbortController | null = null
  private loop: Promise<void> | null = null
  private offset = 0
  /** When the current run of failed polls began; null while polling works. */
  private failingSince: Date | null = null
  /** chat id → when it was last answered with a hint; the oldest entries go first. */
  private readonly replied = new Map<number, number>()

  constructor(
    private readonly db: Db,
    private readonly api: BotApi,
    private readonly log?: PollerLog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    if (this.loop) return
    this.abort = new AbortController()
    this.loop = this.run(this.abort.signal)
    this.log?.info('telegram polling started')
  }

  async stop(): Promise<void> {
    this.abort?.abort()
    await this.loop
    this.loop = null
  }

  private async run(signal: AbortSignal): Promise<void> {
    let wait = RETRY_FIRST_MS
    while (!signal.aborted) {
      try {
        await this.poll(signal)
        wait = RETRY_FIRST_MS
      } catch (error) {
        if (signal.aborted) return
        this.log?.warn(failure(error), 'telegram polling failed')
        await pause(wait, signal)
        wait = Math.min(wait * 2, RETRY_MAX_MS)
      }
    }
  }

  /** Whether the bot reaches Telegram, for the card: offline once polls have failed for a minute in a row. */
  status(now: Date = this.now()): { online: boolean; since: string | null } {
    const since = this.failingSince
    return since && now.getTime() - since.getTime() >= OFFLINE_AFTER_MS ? { online: false, since: since.toISOString() } : { online: true, since: null }
  }

  /** One getUpdates round: handles what came and moves the offset past it. */
  async poll(signal?: AbortSignal): Promise<void> {
    let updates: TelegramUpdate[]
    try {
      updates = await this.api.getUpdates(this.offset, signal)
    } catch (error) {
      if (!signal?.aborted) this.failingSince ??= this.now()
      throw error
    }
    this.failingSince = null
    for (const update of updates) {
      this.offset = Math.max(this.offset, update.update_id + 1)
      try {
        await this.handle(update)
      } catch (error) {
        // One bad update must not stop the rest (or be fetched again forever).
        this.log?.warn(failure(error), 'telegram update failed')
      }
    }
  }

  private async handle(update: TelegramUpdate): Promise<void> {
    const message = update.message
    if (!message || message.chat.type !== 'private') return
    const code = parseStart(message.text)
    if (code === null) return this.reply(message.chat.id, HINT_TEXT)
    const linked = await redeemCode(this.db, code, message.chat.id, this.now())
    // «Готово» is the answer to a live code and always goes; the refusals are rationed.
    if (linked) await this.api.sendMessage(message.chat.id, linkedText(linked.name), { retry: false })
    else await this.reply(message.chat.id, BAD_CODE_TEXT)
  }

  /** A reply to someone who may be a stranger: at most one per chat per few minutes, and a 429 is not waited out. */
  private async reply(chatId: number, text: string): Promise<void> {
    const at = this.now().getTime()
    const last = this.replied.get(chatId)
    if (last !== undefined && at - last < REPLY_EVERY_MS) return
    this.replied.delete(chatId)
    this.replied.set(chatId, at)
    if (this.replied.size > REPLY_MEMORY) this.replied.delete(this.replied.keys().next().value!)
    await this.api.sendMessage(chatId, text, { retry: false })
  }
}
