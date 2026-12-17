// Telegram: linking a chat from one's card and the DTOs of /api/telegram. Which notices go there is the
// per-kind telegram mode (NotificationPrefDto).

/** GET /api/telegram: whether this person has a chat linked, and since when. */
export interface TelegramStatusDto {
  linked: boolean
  linkedAt: string | null
  /**
   * Whether the bot reaches Telegram: offline once its polls have failed for a minute in a row, `since` — from when.
   * null when this server process does not poll (TELEGRAM_POLLING is off).
   */
  bot: { online: boolean; since: string | null } | null
}

/** POST /api/telegram/link: a one-time code inside the bot link `t.me/<bot>?start=<code>`. */
export interface TelegramLinkDto {
  url: string
  expiresAt: string
}

/** How long a link code lives. */
export const TELEGRAM_LINK_TTL_MINUTES = 10

/** Task events the owner's oversight kinds (owner_alert, owner_activity) send to Telegram; the rest stays in the app (PM 29.10). */
export const TELEGRAM_OWNER_EVENTS = ['task_overdue', 'task_completed'] as const

/** A notice older than this is not sent to Telegram any more (the server was down, the chat unreachable). */
export const TELEGRAM_FRESH_HOURS = 24
