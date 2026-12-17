import { visibleWeeklyNotices, weeklyNoticeBodies } from '../rating/weekly-notices'
import { projectNotificationAuthors } from './task-attribution'
import {
  NOTIFICATION_KIND_INFO,
  NOTIFICATION_KINDS,
  pushModesFor,
  TELEGRAM_OWNER_EVENTS,
  type Actor,
  type NotificationDto,
  type NotificationKind,
  type NotificationPrefDto,
  type NotificationPrefInput,
  type NotificationsPage,
  type PushMode,
  type ReadNotificationsInput,
} from '@task-manager/shared/model'
import { and, count, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { dueChangeRequests, notificationDefaults, notificationPrefs, notifications, taskEvents, telegramLinks, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import { liveHub } from '../chats/hub'
import { loadOrg } from '../org/org'
import { tasksByIds } from '../tasks/archive'
import { newMessagesText } from './format'
import { isUuid, type Conn } from '../tasks/repository'

/** What the general chat shows (a mention there, the top five, the colleague poll): opening the chat reads them. */
const GENERAL_CHAT_KINDS: NotificationKind[] = ['mention', 'top_five', 'colleague_poll']

/** A notification about to be written; `dedupeKey` makes a repeat (retry, second tick) a no-op per user. */
export interface NotificationDraft {
  userId: string
  kind: NotificationKind
  taskId: string | null
  /** A group or direct chat (new messages there); at most one of taskId and chatId. */
  chatId?: string | null
  title: string
  body: string
  dedupeKey: string
  /** Kept in the payload: the task event behind it (for the digest), its id, the actor. */
  meta?: Record<string, unknown>
}

/** Where a click on the notification leads inside the app (MainScreen reads these). */
export const urlFor = (taskId: string | null, chatId: string | null = null): string =>
  taskId ? `/?task=${taskId}` : chatId ? `/?chat=${chatId}` : '/?chat=general'

// A forced kind has nothing to choose, so it is not in the settings.
const kindsFor = (actor: Actor): NotificationKind[] =>
  NOTIFICATION_KINDS.filter(
    (kind) => !NOTIFICATION_KIND_INFO[kind].forced && (actor.role === 'owner' || !NOTIFICATION_KIND_INFO[kind].ownerOnly),
  )

/** Push mode per user and kind: the user's own choice, else the admin default, else the built-in one. */
async function pushModes(conn: Conn, userIds: string[]): Promise<(userId: string, kind: NotificationKind) => PushMode> {
  const own = await conn
    .select()
    .from(notificationPrefs)
    .where(and(inArray(notificationPrefs.userId, userIds), eq(notificationPrefs.channel, 'push')))
  const defaults = await conn.select().from(notificationDefaults).where(eq(notificationDefaults.channel, 'push'))
  const byUser = new Map(own.map((row) => [`${row.userId}:${row.event}`, row.mode]))
  const byKind = new Map(defaults.map((row) => [row.event, row.mode]))
  return (userId, kind) => {
    const mode = byUser.get(`${userId}:${kind}`) ?? byKind.get(kind) ?? NOTIFICATION_KIND_INFO[kind].defaultPush
    // A required kind stays on even if «off» got stored somewhere (an old row, an admin default).
    return pushModesFor(kind).includes(mode) ? mode : NOTIFICATION_KIND_INFO[kind].defaultPush
  }
}

/** Telegram mode per user and kind: the user's own choice, else the admin default, else «Не присылать». */
async function telegramModes(conn: Conn, userIds: string[]): Promise<(userId: string, kind: NotificationKind) => PushMode> {
  const own = await conn
    .select()
    .from(notificationPrefs)
    .where(and(inArray(notificationPrefs.userId, userIds), eq(notificationPrefs.channel, 'telegram')))
  const defaults = await conn.select().from(notificationDefaults).where(eq(notificationDefaults.channel, 'telegram'))
  const byUser = new Map(own.map((row) => [`${row.userId}:${row.event}`, row.mode]))
  const byKind = new Map(defaults.map((row) => [row.event, row.mode]))
  return (userId, kind) => byUser.get(`${userId}:${kind}`) ?? byKind.get(kind) ?? 'off'
}

const OWNER_KINDS = new Set<NotificationKind>(['owner_alert', 'owner_activity'])
const OWNER_TELEGRAM_EVENTS = new Set<string>(TELEGRAM_OWNER_EVENTS)

/**
 * Writes the drafts inside the caller's transaction; disabled users and repeated keys are skipped.
 * Returns who got something new, for Notifier.afterCommit.
 */
export async function insertNotifications(conn: Conn, drafts: NotificationDraft[]): Promise<string[]> {
  if (drafts.length === 0) return []
  const userIds = [...new Set(drafts.map((draft) => draft.userId))]
  const active = await conn
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, userIds), isNull(users.disabledAt)))
  const activeIds = new Set(active.map((row) => row.id))
  const modeOf = await pushModes(conn, userIds)
  const telegramOf = await telegramModes(conn, userIds)
  // Telegram is asked only for people who linked a chat; for everyone else it stays «Не присылать».
  const linked = new Set(
    (await conn.select({ userId: telegramLinks.userId }).from(telegramLinks).where(inArray(telegramLinks.userId, userIds))).map((row) => row.userId),
  )

  const rows = drafts
    .filter((draft) => activeIds.has(draft.userId))
    .map((draft) => {
      const pushMode = modeOf(draft.userId, draft.kind)
      const chatId = draft.chatId ?? null
      let telegramMode: PushMode = 'off'
      if (linked.has(draft.userId) && draft.kind !== 'personal_reminder') {
        // «Напомнить» is forced and not in the settings: it comes at once. The owner's oversight kinds send only overdue and completed.
        if (OWNER_KINDS.has(draft.kind) && !OWNER_TELEGRAM_EVENTS.has(String(draft.meta?.event))) telegramMode = 'off'
        else telegramMode = NOTIFICATION_KIND_INFO[draft.kind].forced ? 'instant' : telegramOf(draft.userId, draft.kind)
      }
      return {
        userId: draft.userId,
        event: draft.kind,
        taskId: draft.taskId,
        chatId,
        payload: { ...draft.meta, title: draft.title, body: draft.body, url: urlFor(draft.taskId, chatId) },
        dedupeKey: draft.dedupeKey,
        pushMode,
        // clock_timestamp: rows of one transaction keep their order in the feed.
        createdAt: sql`clock_timestamp()`,
        // Nothing is owed for «Не присылать»; the feed still shows it.
        deliveredAt: pushMode === 'off' ? sql`clock_timestamp()` : null,
        telegramMode,
        // Null: the Telegram sender still owes it (the column defaults to «handled», so older rows never queue).
        telegramDeliveredAt: telegramMode === 'off' ? sql`clock_timestamp()` : null,
      }
    })
  if (rows.length === 0) return []

  const folded = await foldIntoRecent(conn, rows)
  const fresh = rows.filter((row) => !folded.has(row))
  const inserted =
    fresh.length > 0
      ? await conn.insert(notifications).values(fresh).onConflictDoNothing().returning({ userId: notifications.userId })
      : []
  return [...new Set([...inserted.map((row) => row.userId), ...[...folded].map((row) => row.userId)])]
}

/** Several changes to one task reach a person as one notification within this window. */
export const COALESCE_MINUTES = 3
/** One-off notices with their own dedupe keys; never folded into an earlier one. */
const NEVER_FOLD = new Set<string>(['started', 'reminder', 'personal_reminder', 'overdue', 'ping', 'hot_request', 'hot_decision'])

interface PendingRow {
  userId: string
  event: string
  taskId: string | null
  chatId: string | null
  pushMode: PushMode
  telegramMode: PushMode
  payload: Record<string, unknown>
}

/** «Задача» · a  +  «Задача» · b  →  «Задача» · a · b */
function mergeBodies(earlier: unknown, later: unknown): string {
  const parts = [...String(earlier ?? '').split(' · '), ...String(later ?? '').split(' · ')].filter(Boolean)
  return [...new Set(parts)].join(' · ')
}

/**
 * «Сразу» rows that repeat an unread notification of the same kind about the same task from the last few
 * minutes update that one instead (latest title, details added, back on top of the feed) and push nothing.
 * Digest rows are left apart: the 18:00 summary counts every event.
 */
async function foldIntoRecent<T extends PendingRow>(conn: Conn, rows: T[]): Promise<Set<T>> {
  const candidates = rows.filter((row) => (row.taskId !== null || row.chatId !== null) && row.pushMode === 'instant' && !NEVER_FOLD.has(row.event))
  const folded = new Set<T>()
  if (candidates.length === 0) return folded
  const recent = await conn
    .select({
      id: notifications.id,
      userId: notifications.userId,
      taskId: notifications.taskId,
      chatId: notifications.chatId,
      event: notifications.event,
      payload: notifications.payload,
      telegramMode: notifications.telegramMode,
    })
    .from(notifications)
    .where(
      and(
        inArray(notifications.userId, [...new Set(candidates.map((row) => row.userId))]),
        or(
          inArray(notifications.taskId, [...new Set(candidates.flatMap((row) => (row.taskId ? [row.taskId] : [])))]),
          inArray(notifications.chatId, [...new Set(candidates.flatMap((row) => (row.chatId ? [row.chatId] : [])))]),
        ),
        isNull(notifications.readAt),
        eq(notifications.pushMode, 'instant'),
        gt(notifications.createdAt, sql`clock_timestamp() - make_interval(mins => ${COALESCE_MINUTES})`),
      ),
    )
    .orderBy(desc(notifications.createdAt))
  const latest = new Map<string, (typeof recent)[number]>()
  for (const row of recent) {
    const key = `${row.userId}|${row.taskId ?? row.chatId}|${row.event}`
    if (!latest.has(key)) latest.set(key, row)
  }
  for (const row of candidates) {
    const earlier = latest.get(`${row.userId}|${row.taskId ?? row.chatId}|${row.event}`)
    // Telegram follows the row it folds into, so only rows with the same Telegram setting are merged: nothing is lost on the way.
    if (!earlier || earlier.telegramMode !== row.telegramMode) continue
    const payload: Record<string, unknown> =
      row.event === 'chat_message'
        ? // Messages of one chat: not their texts glued together, just how many there are.
          { ...earlier.payload, ...row.payload, count: Number(earlier.payload.count ?? 1) + Number(row.payload.count ?? 1) }
        : { ...earlier.payload, ...row.payload, body: mergeBodies(earlier.payload.body, row.payload.body) }
    if (row.event === 'chat_message') payload.body = newMessagesText(Number(payload.count))
    await conn.update(notifications).set({ payload, createdAt: sql`clock_timestamp()` }).where(eq(notifications.id, earlier.id))
    earlier.payload = payload
    folded.add(row)
  }
  return folded
}

/** Unread counts per user, e.g. for the app icon badge in a push. */
export async function unreadCounts(conn: Conn, userIds: string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) return new Map()
  const rows = await conn
    .select({ userId: notifications.userId, total: count() })
    .from(notifications)
    .where(and(inArray(notifications.userId, userIds), isNull(notifications.readAt), await visibleWeeklyNotices(conn, userIds)))
    .groupBy(notifications.userId)
  return new Map(rows.map((row) => [row.userId, row.total]))
}

// Paging cursor with Postgres' microseconds, as in the chats.
const CURSOR = sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

type Row = typeof notifications.$inferSelect

/** Resolve only the exact immutable event, never the task's newest pending request. Coalescing keeps its latest eventId. */
async function dueRequestIds(conn: Conn, actor: Actor, rows: Row[]): Promise<Map<string, string>> {
  const candidates = rows.filter((row) => row.event === 'due_request' && row.taskId !== null &&
    row.payload.event === 'due_change_requested' && typeof row.payload.eventId === 'string' && isUuid(row.payload.eventId))
  const refs = new Map<string, string>()
  if (candidates.length === 0) return refs
  const events = await conn
    .select({ eventId: taskEvents.id, taskId: taskEvents.taskId, requestId: dueChangeRequests.id })
    .from(taskEvents)
    .innerJoin(dueChangeRequests, and(
      eq(dueChangeRequests.taskId, taskEvents.taskId),
      eq(sql<string>`${dueChangeRequests.id}::text`, sql<string>`${taskEvents.payload}->>'requestId'`),
    ))
    .where(and(
      inArray(taskEvents.id, [...new Set(candidates.map((row) => row.payload.eventId as string))]),
      eq(taskEvents.type, 'due_change_requested'),
    ))
  if (events.length === 0) return refs
  const visible = new Set((await tasksByIds(conn, actor, await loadOrg(conn), events.map((event) => event.taskId))).map((task) => task.id))
  const byEvent = new Map(events.map((event) => [event.eventId, event]))
  for (const row of candidates) {
    const event = byEvent.get(row.payload.eventId as string)
    if (event && event.taskId === row.taskId && visible.has(event.taskId)) refs.set(row.id, event.requestId)
  }
  return refs
}

function toDto(row: Row, dueRequestId: string | null = null): NotificationDto {
  const payload = row.payload
  return {
    id: row.id,
    kind: row.event as NotificationKind,
    taskId: row.taskId,
    chatId: row.chatId,
    dueRequestId,
    title: typeof payload.title === 'string' ? payload.title : 'Уведомление',
    body: typeof payload.body === 'string' ? payload.body : '',
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt ? row.readAt.toISOString() : null,
  }
}

/** The bell: feed, unread count, read marks and the per-kind push settings. */
export class NotificationService {
  constructor(private readonly db: Db) {}

  async page(actor: Actor, query: { before?: string; limit: number }): Promise<NotificationsPage> {
    const conditions = [eq(notifications.userId, actor.id), await visibleWeeklyNotices(this.db, [actor.id])]
    if (query.before) conditions.push(lt(notifications.createdAt, sql`${query.before}::timestamptz`))
    const rows = await this.db
      .select({ row: notifications, cursor: CURSOR })
      .from(notifications)
      .where(and(...conditions))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(query.limit + 1)
    const page = rows.slice(0, query.limit)
    const requestIds = await dueRequestIds(this.db, actor, page.map(({ row }) => row))
    const projected = await projectNotificationAuthors(this.db, page.map(({ row }) => row))
    const weeklyBody = await weeklyNoticeBodies(this.db, projected)
    return {
      items: projected.flatMap(row => {
        const body = weeklyBody(actor.id, row.payload)
        if (body === null) return []
        const dto = toDto(row, requestIds.get(row.id) ?? null)
        return [{ ...dto, body: body ?? dto.body }]
      }),
      nextBefore: rows.length > query.limit ? page[page.length - 1]!.cursor : null,
    }
  }

  async unread(actor: Actor): Promise<number> {
    return (await unreadCounts(this.db, [actor.id])).get(actor.id) ?? 0
  }

  /** Marks the given items, a task's, a chat's or the general chat's items, or all read; the user's other tabs and devices hear about it. */
  async markRead(actor: Actor, input: ReadNotificationsInput): Promise<void> {
    const conditions = [eq(notifications.userId, actor.id), isNull(notifications.readAt)]
    if (input.ids) conditions.push(inArray(notifications.id, input.ids))
    if (input.taskId) conditions.push(eq(notifications.taskId, input.taskId))
    if (input.chatId) conditions.push(eq(notifications.chatId, input.chatId))
    if (input.general) {
      conditions.push(isNull(notifications.taskId), isNull(notifications.chatId), inArray(notifications.event, GENERAL_CHAT_KINDS))
    }
    const updated = await this.db
      .update(notifications)
      .set({ readAt: sql`now()` })
      .where(and(...conditions))
      .returning({ id: notifications.id })
    if (updated.length > 0) liveHub.publish([actor.id], { type: 'notifications.changed' })
  }

  async prefs(actor: Actor): Promise<NotificationPrefDto[]> {
    const modeOf = await pushModes(this.db, [actor.id])
    const telegramOf = await telegramModes(this.db, [actor.id])
    return kindsFor(actor).map((kind) => ({ kind, push: modeOf(actor.id, kind), telegram: telegramOf(actor.id, kind) }))
  }

  async setPref(actor: Actor, input: NotificationPrefInput): Promise<NotificationPrefDto> {
    if (!kindsFor(actor).includes(input.kind)) {
      throw apiError(400, 'validation', { message: 'Этот вид уведомлений только для собственника' })
    }
    if (input.push !== undefined && !pushModesFor(input.kind).includes(input.push)) {
      throw apiError(400, 'validation', { message: 'Уведомления о новых задачах и сроках нельзя отключить' })
    }
    const save = (channel: 'push' | 'telegram', mode: PushMode) =>
      this.db
        .insert(notificationPrefs)
        .values({ userId: actor.id, event: input.kind, channel, mode })
        .onConflictDoUpdate({
          target: [notificationPrefs.userId, notificationPrefs.event, notificationPrefs.channel],
          set: { mode },
        })
    if (input.push !== undefined) await save('push', input.push)
    if (input.telegram !== undefined) await save('telegram', input.telegram)
    const push = (await pushModes(this.db, [actor.id]))(actor.id, input.kind)
    const telegram = (await telegramModes(this.db, [actor.id]))(actor.id, input.kind)
    return { kind: input.kind, push, telegram }
  }
}
