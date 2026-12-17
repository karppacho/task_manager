import {
  hasRight,
  type Actor,
  type AddChatMembersInput,
  type AdminGroupDto,
  type ChatActions,
  type ChatDto,
  type CreateDirectChatInput,
  type CreateGroupChatInput,
  type UpdateChatInput,
} from '@task-manager/shared/model'
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { chatMembers, chats, messages, users, type Chat } from '../../db/schema'
import { apiError } from '../../http/errors'
import { basisOf, journalActor, rightBasis, record } from '../admin/journal'
import { isUuid, type Conn } from '../tasks/repository'
import { liveHub } from './hub'

const LAST_MESSAGE_MAX = 200

const notFound = () => apiError(404, 'not_found', { message: 'Чат не найден' })
const forbidden = (message: string) => apiError(403, 'forbidden', { message })
const invalid = (message: string) => apiError(400, 'validation', { message })
const NO_GROUP_RIGHT = 'Это доступно только тем, у кого есть право «Управлять чужими группами»'

/** The sorted pair of user ids that a direct chat is found by. */
export const directKeyOf = (a: string, b: string): string => [a, b].sort().join(':')

interface Loaded {
  chat: Chat
  /** Active members. */
  memberIds: string[]
}

/** Group and direct chats: list, create, find a person's direct chat, rename, members, close, delete, restore. */
export class ChatGroups {
  constructor(private readonly db: Db) {}

  /** The viewer's chats, latest activity first. */
  async list(actor: Actor): Promise<ChatDto[]> {
    const rows = await this.db
      .select({ chat: chats })
      .from(chats)
      .innerJoin(chatMembers, and(eq(chatMembers.chatId, chats.id), eq(chatMembers.userId, actor.id), isNull(chatMembers.removedAt)))
      .where(isNull(chats.deletedAt))
    return this.toDtos(actor, rows.map((row) => row.chat), 'mine')
  }

  async get(actor: Actor, id: string): Promise<ChatDto> {
    const { chat } = await this.visible(actor, id)
    return this.one(actor, chat)
  }

  async createGroup(actor: Actor, input: CreateGroupChatInput): Promise<ChatDto> {
    const others = [...new Set(input.memberIds)].filter((id) => id !== actor.id)
    await this.requireActive(others)
    const chat = await this.db.transaction(async (tx) => {
      const [created] = await tx.insert(chats).values({ kind: 'group', title: input.title, createdBy: actor.id }).returning()
      await tx.insert(chatMembers).values([
        { chatId: created!.id, userId: actor.id, addedBy: null },
        ...others.map((userId) => ({ chatId: created!.id, userId, addedBy: actor.id })),
      ])
      return created!
    })
    this.changed(chat.id, [actor.id, ...others])
    return this.one(actor, chat)
  }

  /** Finds or creates the only direct chat of this pair. */
  async openDirect(actor: Actor, input: CreateDirectChatInput): Promise<ChatDto> {
    if (input.userId === actor.id) throw invalid('Нельзя написать самому себе')
    await this.requireActive([input.userId])
    const directKey = directKeyOf(actor.id, input.userId)
    const pair = [actor.id, input.userId]
    const [existing] = await this.db.select().from(chats).where(eq(chats.directKey, directKey))
    if (existing) return this.one(actor, existing)
    const [created] = await this.db
      .insert(chats)
      .values({ kind: 'direct', title: null, createdBy: actor.id, directKey })
      .onConflictDoNothing()
      .returning()
    // Lost the race: the other request made the chat; its members may still be on the way, so make sure of them.
    const chat = created ?? (await this.db.select().from(chats).where(eq(chats.directKey, directKey)))[0]!
    await this.db
      .insert(chatMembers)
      .values(pair.map((userId) => ({ chatId: chat.id, userId, addedBy: null })))
      .onConflictDoNothing()
    if (created) this.changed(chat.id, pair)
    return this.one(actor, chat)
  }

  async rename(actor: Actor, id: string, input: UpdateChatInput): Promise<ChatDto> {
    const { chat, memberIds } = await this.manageable(actor, id)
    const [updated] = await this.db.update(chats).set({ title: input.title }).where(eq(chats.id, id)).returning()
    this.changed(id, memberIds)
    return this.one(actor, updated ?? chat)
  }

  /** Adds people; someone removed earlier comes back and sees the whole history again. */
  async addMembers(actor: Actor, id: string, input: AddChatMembersInput): Promise<ChatDto> {
    const { chat, memberIds } = await this.manageable(actor, id)
    const userIds = [...new Set(input.userIds)]
    await this.requireActive(userIds)
    const fresh = userIds.filter((userId) => !memberIds.includes(userId))
    if (fresh.length > 0) {
      await this.db
        .insert(chatMembers)
        .values(fresh.map((userId) => ({ chatId: id, userId, addedBy: actor.id })))
        .onConflictDoUpdate({
          target: [chatMembers.chatId, chatMembers.userId],
          set: { removedAt: null, addedBy: actor.id, addedAt: sql`now()` },
        })
      this.changed(id, [...memberIds, ...fresh])
    }
    return this.one(actor, chat)
  }

  /** Removes a member; one's own id means leaving (any member of a group). */
  async removeMember(actor: Actor, id: string, userId: string): Promise<void> {
    const { chat, memberIds } = await this.visible(actor, id)
    if (chat.kind !== 'group') throw forbidden('Из личного чата нельзя выйти')
    if (userId !== actor.id) await this.manageable(actor, id)
    if (!isUuid(userId) || !memberIds.includes(userId)) throw notFound()
    await this.db
      .update(chatMembers)
      .set({ removedAt: sql`now()` })
      .where(and(eq(chatMembers.chatId, id), eq(chatMembers.userId, userId), isNull(chatMembers.removedAt)))
    // The removed person hears it too, to drop the chat from the screen.
    this.changed(id, memberIds)
  }

  async close(actor: Actor, id: string): Promise<ChatDto> {
    const { chat, memberIds } = await this.manageable(actor, id)
    if (chat.closedAt) return this.one(actor, chat)
    const [updated] = await this.db.update(chats).set({ closedAt: sql`now()` }).where(eq(chats.id, id)).returning()
    this.changed(id, memberIds)
    return this.one(actor, updated ?? chat)
  }

  /** A closed group takes messages again; the same people who may close it. */
  async reopen(actor: Actor, id: string): Promise<ChatDto> {
    const { chat, memberIds } = await this.manageable(actor, id)
    if (!chat.closedAt) return this.one(actor, chat)
    const [updated] = await this.db.update(chats).set({ closedAt: null }).where(eq(chats.id, id)).returning()
    this.changed(id, memberIds)
    return this.one(actor, updated ?? chat)
  }

  /** Soft delete: gone for everyone, the history stays for those with right 8 to restore. */
  async remove(actor: Actor, id: string): Promise<void> {
    const { chat, memberIds } = await this.manageable(actor, id)
    await this.softDelete(actor, chat, memberIds)
  }

  /** Deleted groups for the holders of right 8, without messages (and without the members of groups they are not in). */
  async deleted(actor: Actor): Promise<ChatDto[]> {
    if (!hasRight(actor, 'manage_groups')) throw forbidden(NO_GROUP_RIGHT)
    const rows = await this.db.select().from(chats).where(and(eq(chats.kind, 'group'), isNotNull(chats.deletedAt)))
    return this.toDtos(actor, rows, 'deleted')
  }

  /** Right 8 brings a deleted group back with its history; no membership needed, and the answer carries no messages. */
  async restore(actor: Actor, id: string): Promise<ChatDto> {
    if (!hasRight(actor, 'manage_groups')) throw forbidden(NO_GROUP_RIGHT)
    const [chat] = isUuid(id) ? await this.db.select().from(chats).where(eq(chats.id, id)) : []
    if (!chat || chat.kind !== 'group' || chat.deletedAt === null) throw notFound()
    const restored = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(chats)
        .set({ deletedAt: null, deletedBy: null })
        .where(and(eq(chats.id, id), isNotNull(chats.deletedAt)))
        .returning()
      if (row) await this.journal(tx, actor, 'group_restored', chat, { after: { title: chat.title } })
      return row
    })
    // Another request restored it first.
    if (!restored) throw notFound()
    this.changed(id, await this.activeMembers(id))
    return this.one(actor, restored)
  }

  // ---------- right 8 without membership (the «Администрирование» routes; no messages, no member list) ----------

  /** Every group, deleted ones too: title, creator, how many members, when it was deleted. */
  async adminList(actor: Actor): Promise<AdminGroupDto[]> {
    if (!hasRight(actor, 'manage_groups')) throw forbidden(NO_GROUP_RIGHT)
    const rows = await this.db
      .select({ chat: chats, members: count(chatMembers.userId) })
      .from(chats)
      .leftJoin(chatMembers, and(eq(chatMembers.chatId, chats.id), isNull(chatMembers.removedAt)))
      .where(eq(chats.kind, 'group'))
      .groupBy(chats.id)
      .orderBy(desc(chats.createdAt), desc(chats.id))
    return rows.map(({ chat, members }) => ({
      id: chat.id,
      title: chat.title ?? '',
      creatorId: chat.createdBy,
      members,
      deletedAt: chat.deletedAt ? chat.deletedAt.toISOString() : null,
      createdAt: chat.createdAt.toISOString(),
    }))
  }

  /** Deletes a group softly without reading it (right 8); the history stays for a restore. */
  async adminRemove(actor: Actor, id: string): Promise<void> {
    if (!hasRight(actor, 'manage_groups')) throw forbidden(NO_GROUP_RIGHT)
    const [chat] = isUuid(id) ? await this.db.select().from(chats).where(eq(chats.id, id)) : []
    if (!chat || chat.kind !== 'group' || chat.deletedAt !== null) throw notFound()
    await this.softDelete(actor, chat, await this.activeMembers(id))
  }

  /**
   * The group goes in one write with its journal entry. Deleting someone else's group (the actor is not its creator —
   * they act by right 8) is written to the admin journal; deleting one's own is not.
   */
  private async softDelete(actor: Actor, chat: Chat, memberIds: string[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(chats)
        .set({ deletedAt: sql`now()`, deletedBy: actor.id })
        .where(and(eq(chats.id, chat.id), isNull(chats.deletedAt)))
        .returning({ id: chats.id })
      if (done && chat.createdBy !== actor.id) await this.journal(tx, actor, 'group_deleted', chat, { before: { title: chat.title } })
    })
    this.changed(chat.id, memberIds)
  }

  private async journal(
    tx: Conn,
    actor: Actor,
    action: 'group_deleted' | 'group_restored',
    chat: Chat,
    change: { before?: Record<string, unknown>; after?: Record<string, unknown> },
  ): Promise<void> {
    await record(tx, {
      actor: await journalActor(tx, actor.id),
      action,
      target: { kind: 'chat', id: chat.id, name: chat.title ?? '' },
      ...change,
      basis: basisOf(rightBasis(actor, 'manage_groups')),
    })
  }

  // ---------- helpers ----------

  /** { type: 'chat.changed' } to these people (the members, plus whoever was just removed). */
  private changed(chatId: string, userIds: string[]): void {
    liveHub.publish(userIds, { type: 'chat.changed', chatId })
  }

  private async activeMembers(chatId: string): Promise<string[]> {
    const rows = await this.db
      .select({ userId: chatMembers.userId })
      .from(chatMembers)
      .where(and(eq(chatMembers.chatId, chatId), isNull(chatMembers.removedAt)))
    return rows.map((row) => row.userId)
  }

  /** The chat if the actor is an active member and it is not deleted; 404 otherwise. */
  private async visible(actor: Actor, id: string): Promise<Loaded> {
    if (!isUuid(id)) throw notFound()
    const [chat] = await this.db.select().from(chats).where(and(eq(chats.id, id), isNull(chats.deletedAt)))
    if (!chat) throw notFound()
    const memberIds = await this.activeMembers(id)
    if (!memberIds.includes(actor.id)) throw notFound()
    return { chat, memberIds }
  }

  /** A group the actor may manage: its creator or a holder of right 8, who is a member (membership is what opens the chat). */
  private async manageable(actor: Actor, id: string): Promise<Loaded> {
    const loaded = await this.visible(actor, id)
    if (loaded.chat.kind !== 'group') throw forbidden('Личный чат нельзя изменить')
    if (loaded.chat.createdBy !== actor.id && !hasRight(actor, 'manage_groups')) {
      throw forbidden('Чатом управляют его создатель и сотрудники с правом управлять чужими группами')
    }
    return loaded
  }

  private async requireActive(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return
    const active = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, userIds), isNull(users.disabledAt)))
    if (active.length !== new Set(userIds).size) throw invalid('Добавлять можно только действующих сотрудников')
  }

  private async one(actor: Actor, chat: Chat): Promise<ChatDto> {
    return (await this.toDtos(actor, [chat], 'mine'))[0]!
  }

  private async toDtos(actor: Actor, rows: Chat[], mode: 'mine' | 'deleted'): Promise<ChatDto[]> {
    if (rows.length === 0) return []
    const ids = rows.map((chat) => chat.id)
    const members = await this.db
      .select({ chatId: chatMembers.chatId, userId: chatMembers.userId, disabledAt: users.disabledAt })
      .from(chatMembers)
      .innerJoin(users, eq(users.id, chatMembers.userId))
      .where(and(inArray(chatMembers.chatId, ids), isNull(chatMembers.removedAt)))
    // A holder of right 8 sees groups they are not in (restoring one, the deleted list): there the answer has neither
    // the last message nor the members — only what the person is in is read.
    const memberOf = [...new Set(members.filter((m) => m.userId === actor.id).map((m) => m.chatId))]
    const last =
      mode === 'deleted' || memberOf.length === 0
        ? []
        : await this.db
            .selectDistinctOn([messages.chatId], {
              chatId: messages.chatId,
              authorId: messages.authorId,
              body: messages.body,
              createdAt: messages.createdAt,
            })
            .from(messages)
            .where(and(inArray(messages.chatId, memberOf), isNull(messages.deletedAt)))
            .orderBy(messages.chatId, desc(messages.createdAt), desc(messages.id))
    const lastBy = new Map(last.map((row) => [row.chatId, row]))
    const manages = hasRight(actor, 'manage_groups')

    const dtos = rows.map((chat): { dto: ChatDto; activity: number } => {
      const mine = members.filter((m) => m.chatId === chat.id)
      const isMember = mine.some((m) => m.userId === actor.id)
      const partnerGone = chat.kind === 'direct' && mine.some((m) => m.disabledAt !== null)
      const group = chat.kind === 'group'
      const allowed: ChatActions =
        mode === 'deleted'
          ? { write: false, manage: false, leave: false, restore: manages && group }
          : {
              write: isMember && chat.kind !== 'summaries' && chat.closedAt === null && !partnerGone,
              manage: group && isMember && (chat.createdBy === actor.id || manages),
              leave: group && isMember,
              restore: false,
            }
      const message = lastBy.get(chat.id)
      return {
        dto: {
          id: chat.id,
          kind: chat.kind,
          title: chat.kind === 'summaries' ? 'Сводки Task manager' : chat.title,
          createdBy: chat.createdBy,
          createdAt: chat.createdAt.toISOString(),
          memberIds: isMember ? mine.map((m) => m.userId) : [],
          closedAt: chat.closedAt ? chat.closedAt.toISOString() : null,
          deletedAt: mode === 'deleted' && chat.deletedAt ? chat.deletedAt.toISOString() : null,
          lastMessage: message
            ? { authorId: message.authorId, body: message.body.slice(0, LAST_MESSAGE_MAX), createdAt: message.createdAt.toISOString() }
            : null,
          allowed,
        },
        activity: (message?.createdAt ?? chat.createdAt).getTime(),
      }
    })
    return dtos.sort((a, b) => b.activity - a.activity).map((item) => item.dto)
  }
}
