import {
  canSee,
  hasRight,
  MESSAGE_EDIT_WINDOW_MS,
  participantIds,
  type Actor,
  type AttachmentDto,
  type ColleaguePollPayload,
  type MessageDto,
  type MessageEditInput,
  type MessageInput,
  type MessagesPage,
  type Org,
  type TopFivePayload,
  type Task,
  type UnreadDto,
  type VisibilityContext,
  type WsEvent,
} from '@task-manager/shared/model'
import { and, count, desc, eq, getTableColumns, gt, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { chatMembers, chatReads, chats, messages, sessions, tasks, units, users, type Message } from '../../db/schema'
import { apiError } from '../../http/errors'
import { linkMessageAttachments, loadMessageAttachments } from '../attachments/message-files'
import type { Notifier } from '../notifications/dispatcher'
import { chatMessageText, mentionText } from '../notifications/format'
import { insertNotifications } from '../notifications/service'
import { loadOrg } from '../org/org'
import { actorColumns, actorFields, loadActors, type ActorFields } from '../rights/actor'
import { isUuid, lockTask, participantsKey, visibleTo, type Conn } from '../tasks/repository'
import { audienceOf, GENERAL, taskAudience, type Audience } from './audience'
import { liveHub } from './hub'
import { lockStructure } from '../org/locks'
import { currentActor } from '../admin/guards'
import { EventLog } from '../tasks/events'
import { publishAttentionChanged } from '../tasks/attention'
import { mentionTokens, resolveMentions } from './mentions'
import { visibleChatTasks } from './visibility'
import { summaryMessagesFor } from '../manager-summaries/delivery'

export const PAGE_DEFAULT = 50
export const PAGE_MAX = 100

const notFound = () => apiError(404, 'not_found', { message: 'Чат не найден' })
const forbidden = (message: string) => apiError(403, 'forbidden', { message })
const READ_ONLY = 'Задача завершена — чат только для чтения'

/** A card in the general chat: the weekly top five or the opened colleague poll. */
export type SystemMessageInput =
  | { kind: 'top_five'; payload: TopFivePayload; body: string }
  | { kind: 'colleague_poll'; payload: ColleaguePollPayload; body: string }

/** Ids of the connected users `sees` lets through. */
function whoSees(sees: (actor: Actor) => boolean): string[] {
  return liveHub
    .connected()
    .filter(sees)
    .map((actor) => actor.id)
}

function attributedMessage(message: MessageDto, audience: Audience, viewerId: string): MessageDto {
  if (!audience.attributedId || !message.authorId) return message
  return { ...message, authorId: audience.attributedId(viewerId, message.authorId),
    attachments: message.attachments.map(file => ({ ...file, uploadedBy: audience.attributedId!(viewerId, file.uploadedBy) })) }
}

function publishTo(audience: Audience, event: WsEvent): void {
  if (audience === GENERAL) return liveHub.broadcast(event)
  if (audience.task && 'message' in event) {
    for (const id of whoSees(audience.sees)) liveHub.publish([id], { ...event, message: attributedMessage(event.message, audience, id) })
    return
  }
  liveHub.publish(whoSees(audience.sees), event)
}

/** Sends `event` to every connected user who can see the chat (general: everyone connected). */
export async function publishToChat(conn: Conn, chatKey: string, event: WsEvent): Promise<void> {
  const audience = await audienceOf(conn, chatKey)
  if (!audience) return
  if (audience.taskId === null) return publishTo(audience, event)
  // Task payloads are selected and sent under the same membership lock as observer removal.
  await conn.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    await lockTask(tx, audience.taskId!)
    const current = await taskAudience(tx, audience.taskId!)
    if (current) publishTo(current, event)
  })
}

/** Connected users who can see the task, taken before a change that may hide it from some of them. */
export function connectedViewers(task: Task, ctx: VisibilityContext): string[] {
  return whoSees((actor) => canSee(actor, task, ctx))
}

/** What a change of a task must know of the time before it, taken before the commit. */
export interface TaskBefore {
  /** Connected people who saw the task then (connectedViewers): one who sees it no longer is told it is gone. */
  viewers: string[]
  /**
   * participantsKey() of its family then. Who sees which task depends on who takes part in the task, its parent and its subtasks
   * (policy.ts canSee), so when the family now differs, tasks other than this one may have come into view or left it.
   */
  participants?: string
  /** The same, said outright: a subtask was added to a parent that had viewers already. */
  resync?: boolean
}

const NO_ONE: TaskBefore = { viewers: [] }

/**
 * Tells the connected people about a task that has changed, each what concerns them (LIVE_PROTOCOL 2; hub.ts gives an older app the
 * old events):
 *   - who sees it now: `task.changed` with the task as it is now;
 *   - who saw it before and no longer does: `task.removed` — the id and nothing else;
 *   - when who takes part in the family has changed (`before.participants`, `before.resync`): `tasks.resync` to those who saw it
 *     before and those who see it now, and no task — the list is loaded again, which sets right every task of the family.
 * Nobody else is told anything: the task goes only where the family's own canSee lets it (chats/audience.ts).
 */
export async function publishTaskChanged(conn: Conn, taskId: string, before: TaskBefore = NO_ONE): Promise<void> {
  await conn.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    await lockTask(tx, taskId)
    await publishLockedTaskChanged(tx, taskId, before)
  })
}

async function publishLockedTaskChanged(conn: Conn, taskId: string, before: TaskBefore): Promise<void> {
  const audience = await taskAudience(conn, taskId)
  if (!audience?.task || !audience.family) return void liveHub.publish(before.viewers, { type: 'task.removed', taskId })
  const seeing = whoSees(audience.sees)
  if (before.resync || (before.participants !== undefined && before.participants !== participantsKey(audience.family))) {
    return liveHub.publish([...before.viewers, ...seeing], { type: 'tasks.resync' })
  }
  for (const actor of liveHub.connected().filter(audience.sees)) {
    liveHub.publish([actor.id], { type: 'task.changed', taskId, task: audience.taskForViewer?.(actor) ?? audience.task })
  }
  const still = new Set(seeing)
  const gone = before.viewers.filter((id) => !still.has(id))
  if (gone.length > 0) liveHub.publish(gone, { type: 'task.removed', taskId })
}

/**
 * For the heartbeat: the person behind a socket's session as they are now, rights included; null when the session ended
 * or the user was disabled.
 */
export async function sessionActor(conn: Conn, sessionId: string): Promise<ActorFields | null> {
  const [row] = await conn
    .select(actorColumns)
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(units, eq(units.id, users.unitId))
    .where(and(eq(sessions.id, sessionId), gt(sessions.expiresAt, new Date()), isNull(users.disabledAt)))
    .limit(1)
  return row ? actorFields(row) : null
}

/** After a change of these people's rights, department or account: their open sockets take it at once (hub.refresh). */
export async function refreshLive(conn: Conn, ids: Iterable<string>, tasksMayChange = false): Promise<void> {
  const affected = [...ids]
  await liveHub.refresh(affected, online => loadActors(conn, online))
  if (tasksMayChange) liveHub.publish(affected, { type: 'data.changed' })
}

// Paging cursor with Postgres' microseconds, so `before` never cuts between two rows a JS Date can't tell apart.
const CURSOR = sql<string>`to_char(${messages.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const visiblePublication = (key: string): SQL =>
  sql`(${messages.kind} IS DISTINCT FROM 'top_five' OR coalesce(${messages.payload}->>'audienceKey', 'company') = ${key})`

const chatFilter = (audience: Audience): SQL =>
  audience.taskId !== null
    ? eq(messages.taskId, audience.taskId)
    : audience.chatId !== null
      ? eq(messages.chatId, audience.chatId)
      : and(isNull(messages.taskId), isNull(messages.chatId))!

function toMessageDto(row: Message, mentions: string[], attachments: AttachmentDto[] = []): MessageDto {
  const deleted = row.deletedAt !== null
  return {
    id: row.id,
    chatKey: row.taskId ?? row.chatId ?? 'general',
    taskId: row.taskId,
    chatId: row.chatId,
    authorId: row.authorId,
    kind: row.kind,
    // Ordinary messages may store internal file order; only system messages expose their typed payload.
    payload: deleted || row.kind === null ? null : ((row.payload ?? null) as MessageDto['payload']),
    body: deleted ? '' : row.body,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt ? row.editedAt.toISOString() : null,
    deleted,
    mentions: deleted ? [] : mentions,
    // A deleted message's files are gone with it (GET /attachments/:id answers 404).
    attachments: deleted ? [] : attachments,
    via: row.via,
  }
}

export class ChatService {
  constructor(
    private readonly db: Db,
    private readonly notifier?: Notifier,
  ) {}

  async page(actor: Actor, chatKey: string, query: { before?: string; limit: number }): Promise<MessagesPage> {
    const audience = await this.visible(actor, chatKey)
    const conditions = [chatFilter(audience)]
    if (audience === GENERAL) {
      const key = (await loadOrg(this.db)).directionRootOf(actor.id) ?? 'company'
      conditions.push(visiblePublication(key))
    }
    if (query.before) conditions.push(lt(messages.createdAt, sql`${query.before}::timestamptz`))
    const select = (where: SQL | undefined) =>
      this.db
        .select({ ...getTableColumns(messages), cursor: CURSOR })
        .from(messages)
        .where(where)
        .orderBy(desc(messages.createdAt), desc(messages.id))

    const rows = await select(and(...conditions)).limit(query.limit + 1)
    let page = rows
    let nextBefore: string | null = null
    if (rows.length > query.limit) {
      page = rows.slice(0, query.limit)
      const edge = page[page.length - 1]!.cursor
      if (rows[query.limit]!.cursor === edge) {
        // `before` is exclusive: messages sharing the edge timestamp go to one page together.
        page = page.filter((row) => row.cursor !== edge)
        if (page.length === 0) page = await select(and(...conditions, eq(messages.createdAt, sql`${edge}::timestamptz`)))
      }
      nextBefore = page[page.length - 1]!.cursor
    }
    if (audience.chatKind === 'summaries') {
      const projected = await this.db.transaction(async tx => summaryMessagesFor(tx, await currentActor(tx, actor), page),
        { isolationLevel: 'repeatable read' })
      return { messages: projected, nextBefore }
    }
    return { messages: (await this.toDtos(page, audience)).map(message => attributedMessage(message, audience, actor.id)), nextBefore }
  }

  async post(actor: Actor, chatKey: string, input: MessageInput): Promise<MessageDto> {
    return this.write(actor, await this.visible(actor, chatKey), input)
  }

  /** A comment through an AI assistant: only a task's chat; the general, group and direct chats are «не найдено». */
  async postToTask(actor: Actor, taskId: string, input: MessageInput): Promise<MessageDto> {
    const audience = await audienceOf(this.db, taskId)
    if (!audience || audience.taskId === null || !audience.sees(actor)) {
      throw apiError(404, 'not_found', { message: 'Задача не найдена: через нейросеть комментарий пишется только в чат задачи' })
    }
    return this.write(actor, audience, input)
  }

  private async write(actor: Actor, audience: Audience, input: MessageInput): Promise<MessageDto> {
    let attentionChanged: Iterable<string> = []
    const row = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      if (audience.taskId !== null) await lockTask(tx, audience.taskId)
      const current = await this.visible(actor, audience.key, tx)
      if (current.taskId !== audience.taskId || current.chatId !== audience.chatId) throw notFound()
      audience = current
      if (!audience.writes(actor)) throw forbidden(audience.readOnlyMessage ?? READ_ONLY)
      const [inserted] = await tx
        .insert(messages)
        .values({ taskId: audience.taskId, chatId: audience.chatId, authorId: actor.id, body: input.body, via: actor.via ?? null })
        .returning()
      await linkMessageAttachments(tx, {
        actorId: actor.id,
        chatKey: audience.key,
        messageId: inserted!.id,
        attachmentIds: input.attachmentIds ?? [],
      })
      if (audience.task) {
        const log = new EventLog(tx, actor)
        await log.record(audience.task, 'task_commented', { messageId: inserted!.id })
        attentionChanged = log.attentionChanged
      }
      return inserted
    })
    publishAttentionChanged(attentionChanged)
    const [message] = await this.toDtos([row!], audience)
    await this.publishMessage(audience, { type: 'message.created', message: message! })
    await this.notifyMessage(actor, row!, message!.mentions, audience, true)
    return message!
  }

  /**
   * A system message (no author, shown as a card) in the general chat; live message.created like post().
   * Pass conn to write inside the caller's transaction.
   */
  async postSystem(input: SystemMessageInput, conn: Conn = this.db, audienceKey?: string): Promise<MessageDto> {
    const [row] = await conn
      .insert(messages)
      .values({ taskId: null, authorId: null, kind: input.kind, payload: { ...input.payload, ...(audienceKey ? { audienceKey } : {}) }, body: input.body })
      .returning()
    const message = toMessageDto(row!, [])
    return message
  }

  /** Dispatch only committed system cards under the viewer's current organization snapshot. */
  async publishSystem(cards: readonly MessageDto[]): Promise<void> {
    if (!cards.length) return
    await this.db.transaction(async tx => {
      await lockStructure(tx, 'read')
      const org = await loadOrg(tx)
      for (const message of cards) {
        const event = { type: 'message.created' as const, message }
        if (message.kind === 'top_five') {
          const key = (message.payload as { audienceKey?: string } | null)?.audienceKey ?? 'company'
          liveHub.publish(whoSees(actor => org.isActive(actor.id) && (org.directionRootOf(actor.id) ?? 'company') === key), event)
        } else publishTo(GENERAL, event)
      }
    })
  }

  async edit(actor: Actor, messageId: string, input: MessageEditInput): Promise<MessageDto> {
    const { row, updated, audience } = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      const { row, audience } = await this.ownMessage(actor, messageId, tx)
      let updated = row
      if (input.body !== row.body) {
        const [next] = await tx
          .update(messages)
          .set({ body: input.body, editedAt: new Date() })
          .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
          .returning()
        if (!next) throw forbidden('Сообщение уже удалено')
        updated = next
      }
      return { row, updated, audience }
    })
    const [message] = await this.toDtos([updated], audience)
    if (updated !== row) {
      await this.publishMessage(audience, { type: 'message.updated', message: message! })
      await this.notifyMessage(actor, updated, message!.mentions, audience, false)
    }
    return message!
  }

  /** Soft delete: the row stays in history with an empty body. */
  async remove(actor: Actor, messageId: string): Promise<void> {
    const { deleted, audience } = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      const { row, audience } = await this.ownMessage(actor, messageId, tx)
      const [deleted] = await tx
        .update(messages)
        .set({ body: '', deletedAt: new Date() })
        .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
        .returning()
      return { deleted, audience }
    })
    if (!deleted) return
    await this.publishMessage(audience, { type: 'message.deleted', message: toMessageDto(deleted, []) })
  }

  /** Called after message transactions commit; ordinary chat publishing keeps its existing path. */
  private async publishMessage(audience: Audience, event: WsEvent): Promise<void> {
    if (audience.taskId === null) publishTo(audience, event)
    else await publishToChat(this.db, audience.key, event)
  }

  async markRead(actor: Actor, chatKey: string): Promise<void> {
    const audience = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      const audience = await this.visible(actor, chatKey, tx)
      // Database time, the same clock that stamps messages.created_at.
      let readAt = sql`now()`
      if (audience.chatKind === 'summaries') {
        // The scheduler can give two simultaneously delivered messages distinct millisecond stamps.
        // Serialize against insertion so a later read includes both, and a later delivery stays unread.
        await tx.select({ id: chats.id }).from(chats).where(eq(chats.id, chatKey)).for('update')
        const latest = tx.select({ at: sql`max(${messages.createdAt})` }).from(messages).where(eq(messages.chatId, chatKey))
        readAt = sql`greatest(clock_timestamp(), (${latest}))`
      }
      await tx
        .insert(chatReads)
        .values({ userId: actor.id, chatKey: audience.key, lastReadAt: readAt })
        .onConflictDoUpdate({ target: [chatReads.userId, chatReads.chatKey], set: { lastReadAt: readAt } })
      return audience
    })
    liveHub.publish([actor.id], { type: 'chat.read', chatKey: audience.key, userId: actor.id })
  }

  /** Messages from others after the viewer's read marker (never read = all), per visible chat. */
  async unread(actor: Actor): Promise<UnreadDto> {
    const seesAll = hasRight(actor, 'see_all_tasks')
    const org = await loadOrg(this.db)
    // Only the chats of tasks the viewer may see (the list's own filter, visibleTo): otherwise every message of every task they never
    // opened counts as unread, and thousands of chats come back to be checked one by one («Долг» 16: seconds for one call at 10 000 tasks).
    const visibleChats = !seesAll
      ? or(isNull(messages.taskId), inArray(messages.taskId, this.db.select({ id: tasks.id }).from(tasks).where(visibleTo(this.db, org, actor))))
      : undefined
    const rows = await this.db
      .select({ taskId: messages.taskId, total: count() })
      .from(messages)
      .leftJoin(
        chatReads,
        and(eq(chatReads.userId, actor.id), eq(chatReads.chatKey, sql`coalesce(${messages.taskId}::text, 'general')`)),
      )
      .where(
        and(
          // System messages (no author) are unread for everyone.
          or(isNull(messages.authorId), ne(messages.authorId, actor.id)),
          isNull(messages.deletedAt),
          isNull(messages.chatId),
          or(isNull(chatReads.lastReadAt), gt(messages.createdAt, chatReads.lastReadAt)),
          visibleChats,
          visiblePublication(org.directionRootOf(actor.id) ?? 'company'),
        ),
      )
      .groupBy(messages.taskId)

    const result: UnreadDto = { general: 0, tasks: {}, chats: await this.unreadChats(actor) }
    const perTask = new Map<string, number>()
    for (const row of rows) {
      if (row.taskId === null) result.general = row.total
      else if (row.total > 0) perTask.set(row.taskId, row.total)
    }
    // Right 5 sees every task; anyone else's chats are confirmed with canSee, as the list's rows are.
    const visible = seesAll ? [...perTask.keys()] : await this.visibleTaskIds(actor, [...perTask.keys()], org)
    for (const taskId of visible) result.tasks[taskId] = perTask.get(taskId)!
    return result
  }

  /**
   * Group and direct chats the viewer is an active member of (not deleted): messages from others after the
   * later of the read marker and the moment they were (re)added.
   */
  private async unreadChats(actor: Actor): Promise<Record<string, number>> {
    const rows = await this.db
      .select({ chatId: messages.chatId, total: count() })
      .from(messages)
      .innerJoin(chats, and(eq(chats.id, messages.chatId), isNull(chats.deletedAt)))
      .innerJoin(
        chatMembers,
        and(eq(chatMembers.chatId, messages.chatId), eq(chatMembers.userId, actor.id), isNull(chatMembers.removedAt)),
      )
      .leftJoin(chatReads, and(eq(chatReads.userId, actor.id), eq(chatReads.chatKey, sql`${messages.chatId}::text`)))
      .where(
        and(
          or(isNull(messages.authorId), ne(messages.authorId, actor.id)),
          isNull(messages.deletedAt),
          gt(messages.createdAt, chatMembers.addedAt),
          or(isNull(chatReads.lastReadAt), gt(messages.createdAt, chatReads.lastReadAt)),
        ),
      )
      .groupBy(messages.chatId)
    const result: Record<string, number> = {}
    for (const row of rows) if (row.chatId !== null && row.total > 0) result[row.chatId] = row.total
    return result
  }

  // ---------- helpers ----------

  /**
   * Feed + push for the people @mentioned (toDtos keeps only those who can see the chat) and, for a new message in
   * a task, group or direct chat, for its other participants (including task observers). Those mentioned get the
   * mention, not a second notice. The key is per message, so an edit notifies only someone it newly mentions.
   */
  private async notifyMessage(actor: Actor, row: Message, mentioned: string[], audience: Audience, isNew: boolean): Promise<void> {
    const mentionedIds = mentioned.filter((id) => id !== actor.id)
    const messageRecipients = audience.task
      ? [...new Set([...participantIds(audience.task), ...audience.task.observerIds])]
      : audience.memberIds
    const plainIds = isNew ? messageRecipients.filter((id) => id !== actor.id && !mentionedIds.includes(id)) : []
    if (mentionedIds.length === 0 && plainIds.length === 0) return
    try {
      const notified = await this.db.transaction(async (tx) => {
        await lockStructure(tx, 'read')
        actor = await currentActor(tx, actor)
        // Serialize task participant changes with notification audience selection.
        if (audience.taskId !== null) await lockTask(tx, audience.taskId)
        const [present] = await tx.select().from(messages).where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
        const current = await audienceOf(tx, audience.key)
        if (!present || !current || !current.sees(actor)) return []
        row = present
        audience = current
        const people = await loadActors(tx, mentionedIds)
        // Scoped task reading does not subscribe people to persistent message notifications.
        const stillMentioned = mentionedIds.filter((id) => {
          const person = people.get(id)
          return person !== undefined && audience.sees({ ...person, taskVisibilityScope: undefined })
        })
        const recipients = audience.task
          ? [...new Set([...participantIds(audience.task), ...audience.task.observerIds])]
          : audience.memberIds
        const stillPlain = isNew ? recipients.filter((id) => id !== actor.id && !stillMentioned.includes(id)) : []
        const [author] = await tx
          .select({ firstName: users.firstName, lastName: users.lastName })
          .from(users)
          .where(eq(users.id, actor.id))
        const authorName = author ? `${author.firstName} ${author.lastName}` : 'Сотрудник'
        const [task] = audience.taskId
          ? await tx.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, audience.taskId))
          : []
        const place = audience.chatId === null ? null : (audience.title ?? 'Личный чат')
        const mention = mentionText(authorName, task?.title ?? null, row.body, place)
        const plain = chatMessageText(authorName, task ? `«${task.title}»` : audience.title, row.body)
        return insertNotifications(tx, [
          ...stillMentioned.map((userId) => ({
            userId,
            kind: 'mention' as const,
            taskId: audience.taskId,
            chatId: audience.chatId,
            ...mention,
            dedupeKey: `mention:${row.id}`,
            meta: { event: 'mention', messageId: row.id, actorId: actor.id },
          })),
          ...stillPlain.map((userId) => ({
            userId,
            kind: 'chat_message' as const,
            taskId: audience.taskId,
            chatId: audience.chatId,
            ...plain,
            dedupeKey: `chat_message:${row.id}`,
            meta: { event: 'chat_message', messageId: row.id, actorId: actor.id, count: 1 },
          })),
        ])
      })
      this.notifier?.afterCommit(notified)
    } catch (error) {
      // The message is saved; a lost notice must not turn the send into an error.
      this.notifier?.log?.warn({ err: error, messageId: row.id }, 'message notification failed')
    }
  }

  /** The chat if the actor can see it; 404 otherwise (also for chats that don't exist). */
  private async visible(actor: Actor, chatKey: string, conn: Conn = this.db): Promise<Audience> {
    const audience = await audienceOf(conn, chatKey)
    if (!audience || !audience.sees(actor)) throw notFound()
    return audience
  }

  /** A message the actor may still change: own, not deleted, within the edit window, chat not read-only. */
  private async ownMessage(actor: Actor, messageId: string, conn: Conn = this.db): Promise<{ row: Message; audience: Audience }> {
    if (!isUuid(messageId)) throw notFound()
    const [row] = await conn.select().from(messages).where(eq(messages.id, messageId))
    if (!row) throw notFound()
    if (row.taskId !== null) await lockTask(conn, row.taskId)
    const audience = await audienceOf(conn, row.taskId ?? row.chatId ?? 'general')
    if (!audience || !audience.sees(actor)) throw notFound()
    if (row.authorId === null) throw forbidden('Системное сообщение нельзя изменить')
    if (row.authorId !== actor.id) throw forbidden('Менять можно только свои сообщения')
    if (row.deletedAt) throw forbidden('Сообщение уже удалено')
    if (Date.now() - row.createdAt.getTime() > MESSAGE_EDIT_WINDOW_MS) {
      throw forbidden('Прошло больше 15 минут — сообщение уже не изменить')
    }
    if (!audience.writes(actor)) throw forbidden(audience.readOnlyMessage ?? READ_ONLY)
    return { row, audience }
  }

  /** Mentions are kept only for active users who can see the chat. */
  private async toDtos(rows: Message[], audience: Audience): Promise<MessageDto[]> {
    const tokens = [...new Set(rows.filter((row) => row.deletedAt === null).flatMap((row) => mentionTokens(row.body)))]
    const idsByLogin = new Map<string, string>()
    if (tokens.length > 0) {
      // Rights included: right 5 sees every task chat, so it can be mentioned in any of them.
      const found = await this.db
        .select({ login: users.login, ...actorColumns })
        .from(users)
        .leftJoin(units, eq(units.id, users.unitId))
        .where(and(inArray(users.login, tokens), isNull(users.disabledAt)))
      for (const row of found) if (audience.sees(actorFields(row))) idsByLogin.set(row.login, row.id)
    }
    const files = await loadMessageAttachments(this.db, rows.filter((row) => row.deletedAt === null).map((row) => row.id))
    return rows.map((row) => toMessageDto(row, resolveMentions(row.body, idsByLogin), files.get(row.id)))
  }

  /** Which of `taskIds` the actor can see, judged with each task's parent and subtasks (keepVisible). */
  private async visibleTaskIds(actor: Actor, taskIds: string[], org: Org): Promise<string[]> {
    const seen = await visibleChatTasks(this.db, actor, taskIds, org)
    return taskIds.filter((id) => seen.has(id))
  }
}
