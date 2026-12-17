import { visibleAuthorId, allowedActions, canSee, type Actor, type ChatKey, type Task } from '@task-manager/shared/model'
import { and, eq, isNull } from 'drizzle-orm'
import { chatMembers, chats, users, type Chat } from '../../db/schema'
import { loadOrg } from '../org/org'
import { contextFrom, isUuid, loadFamily, taskForViewer, type Conn } from '../tasks/repository'

/** Who reads and who writes one chat: the general chat, a task chat, a group or a direct chat. */
export interface Audience {
  key: ChatKey
  /** Set for a task chat. */
  taskId: string | null
  /** Set for a group or direct chat. */
  chatId: string | null
  sees: (actor: Actor) => boolean
  /** False for everyone in a done task's chat. */
  writes: (actor: Actor) => boolean
  /** Why nobody can write, for the 403 answer; the default text is about a done task. */
  readOnlyMessage?: string
  /** Group or direct chat only: the active members (empty otherwise). */
  memberIds: string[]
  /** Group or direct chat only: the group's name (null for a direct chat), and the kind. */
  title: string | null
  chatKind: Chat['kind'] | null
  /**
   * Task chat only: the task as it is now, and its family (the task, its parent, its subtasks) as loaded to judge who sees it. The
   * task is loaded once; taskForViewer projects hidden child counters for direct observers before live publication.
   */
  task?: Task
  attributedId?: (viewerId: string, personId: string) => string
  taskForViewer?: (actor: Actor) => Task
  family?: readonly Task[]
}

export const GENERAL: Audience = {
  key: 'general',
  taskId: null,
  chatId: null,
  sees: () => true,
  writes: () => true,
  memberIds: [],
  title: null,
  chatKind: null,
}

/**
 * The chat behind `chatKey`, or null when there is no such chat. Task chats follow task visibility,
 * group and direct chats their members. Shared by the chats and the chat files (who may open a file = who sees its chat).
 */
export async function audienceOf(conn: Conn, chatKey: string): Promise<Audience | null> {
  if (chatKey === 'general') return GENERAL
  if (!isUuid(chatKey)) return null
  const [chat] = await conn.select().from(chats).where(eq(chats.id, chatKey))
  if (chat) return chatAudience(conn, chat)
  return taskAudience(conn, chatKey)
}

/** The chat of a task and who sees it, with the task and its family as they are now; null when there is no such task. */
export async function taskAudience(conn: Conn, taskId: string): Promise<Audience | null> {
  if (!isUuid(taskId)) return null
  const family = await loadFamily(conn, taskId)
  const task = family.find((t) => t.id === taskId)
  if (!task) return null
  const byId = new Map(family.map((t) => [t.id, t]))
  const ctx = contextFrom(task, byId, family.filter((t) => t.parentId === task.id), await loadOrg(conn))
  return {
    key: task.id,
    taskId: task.id,
    chatId: null,
    sees: (actor) => canSee(actor, task, ctx),
    writes: (actor) => allowedActions(actor, task, ctx).comment,
    memberIds: [],
    title: null,
    chatKind: null,
    task,
    attributedId: (viewerId, personId) => personId === task.authorId ? visibleAuthorId(task, viewerId, ctx.org) : personId,
    taskForViewer: (actor) => taskForViewer(actor, task, ctx, family.filter((child) => child.parentId === task.id)),
    family,
  }
}

/**
 * A group or direct chat: seen by its active members unless deleted; written unless closed
 * (or, in a direct chat, the other person is disabled).
 */
async function chatAudience(conn: Conn, chat: Chat): Promise<Audience> {
  const members = await conn
    .select({ userId: chatMembers.userId, disabledAt: users.disabledAt })
    .from(chatMembers)
    .innerJoin(users, eq(users.id, chatMembers.userId))
    .where(and(eq(chatMembers.chatId, chat.id), isNull(chatMembers.removedAt)))
  const memberIds = members.map((m) => m.userId)
  const memberSet = new Set(memberIds)
  const deleted = chat.deletedAt !== null
  const closed = chat.closedAt !== null
  const partnerGone = chat.kind === 'direct' && members.some((m) => m.disabledAt !== null)
  if (chat.kind === 'summaries') {
    return {
      key: chat.id, taskId: null, chatId: chat.id, chatKind: chat.kind,
      sees: actor => !deleted && actor.id === chat.createdBy && memberSet.has(actor.id),
      writes: () => false, readOnlyMessage: 'Сводки доступны только для чтения',
      memberIds: [chat.createdBy], title: 'Сводки Task manager',
    }
  }
  return {
    key: chat.id,
    taskId: null,
    chatId: chat.id,
    sees: (actor) => !deleted && memberSet.has(actor.id),
    writes: (actor) => !deleted && memberSet.has(actor.id) && !closed && !partnerGone,
    readOnlyMessage: closed ? 'Чат закрыт — писать в него нельзя' : 'Собеседник отключён — чат только для чтения',
    memberIds,
    title: chat.title,
    chatKind: chat.kind,
  }
}
