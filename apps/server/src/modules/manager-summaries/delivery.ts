import { visibleAuthorId, type Actor, type ManagerSummaryPayload, type ManagerSummaryTask, type MessageDto } from '@task-manager/shared/model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { chatMembers, chats, managerSummaryTasks, messages, users, type Message } from '../../db/schema'
import { liveHub } from '../chats/hub'
import { visibleChatTasks } from '../chats/visibility'
import { loadOrg } from '../org/org'
import type { Conn } from '../tasks/repository'

/** Called inside the scheduler checkpoint transaction; concurrent standalone callers also get an atomic write. */
export async function storeManagerSummaries(conn: Conn, reports: Map<string, ManagerSummaryPayload>): Promise<string[]> {
  if (!reports.size) return []
  return conn.transaction(async tx => {
    const sent: string[] = []
    // A consistent lock order also allows two workers to retry overlapping recipient lists.
    for (const userId of [...reports.keys()].sort()) {
      const report = reports.get(userId)!
      const { tasks, ...period } = report
      const [created] = await tx.insert(chats).values({ kind: 'summaries', createdBy: userId }).onConflictDoNothing().returning({ id: chats.id })
      const chat = created ?? (await tx.select({ id: chats.id }).from(chats)
        .where(and(eq(chats.kind, 'summaries'), eq(chats.createdBy, userId))).for('update'))[0]!
      if (created) await tx.insert(chatMembers).values({ chatId: chat.id, userId })
      // Browser dates have millisecond precision. Two slots in the same transaction must keep their order
      // in pagination, the list and the live feed. Use delivery time even if recovering an older period.
      const last = tx.select({ at: sql`max(${messages.createdAt})` }).from(messages).where(eq(messages.chatId, chat.id))
      const [message] = await tx.insert(messages).values({
        chatId: chat.id, kind: 'manager_summary', payload: period,
        body: report.period === 'week' ? 'Недельная сводка' : 'Месячная сводка',
        createdAt: sql`greatest(clock_timestamp(), (${last}) + interval '1 millisecond')`,
      }).onConflictDoNothing().returning({ id: messages.id })
      if (!message) continue
      for (let offset = 0; offset < tasks.length; offset += 500) {
        await tx.insert(managerSummaryTasks).values(tasks.slice(offset, offset + 500).map((task, index) => ({
          messageId: message.id, taskId: task.taskId, position: offset + index, snapshot: task,
        })))
      }
      sent.push(userId)
    }
    return sent
  })
}

/** A frozen result remains available only while its recipient may still see the source task. */
export async function summaryMessagesFor(conn: Conn, actor: Actor, rows: Message[]): Promise<MessageDto[]> {
  if (!rows.length) return []
  const details = await conn.select().from(managerSummaryTasks).where(inArray(managerSummaryTasks.messageId, rows.map(row => row.id)))
    .orderBy(managerSummaryTasks.messageId, managerSummaryTasks.position)
  const ids = [...new Set(details.map(detail => detail.taskId))]
  const org = await loadOrg(conn)
  const visible = await visibleChatTasks(conn, actor, ids, org)
  const masked = new Map<string, string>()
  for (const task of visible.values()) {
    const authorId = visibleAuthorId(task, actor.id, org)
    if (authorId !== task.authorId) masked.set(task.id, authorId)
  }
  const names = masked.size ? await conn.select({ id: users.id, first: users.firstName, last: users.lastName }).from(users)
    .where(inArray(users.id, [...new Set(masked.values())])) : []
  const namesById = new Map(names.map(person => [person.id, person.first + ' ' + person.last]))
  const byMessage = new Map<string, ManagerSummaryTask[]>()
  for (const { messageId, taskId, snapshot } of details) {
    if (!visible.has(taskId)) continue
    const maskedId = masked.get(taskId)
    const list = byMessage.get(messageId) ?? []
    list.push(maskedId ? { ...snapshot, authorName: namesById.get(maskedId) ?? '' } : snapshot)
    byMessage.set(messageId, list)
  }
  return rows.map(row => {
    const report = row.payload as unknown as Omit<ManagerSummaryPayload, 'tasks'>
    return {
      id: row.id, chatKey: row.chatId!, chatId: row.chatId, taskId: null, authorId: null,
      kind: 'manager_summary', payload: { ...report, tasks: byMessage.get(row.id) ?? [] }, body: row.body,
      createdAt: row.createdAt.toISOString(), editedAt: null, deleted: false, mentions: [], attachments: [], via: null,
    }
  })
}

/** Only invalidate the recipient's private chat. Its contents are projected at the next authenticated HTTP read. */
export async function publishManagerSummaries(db: Db, recipients: readonly string[]): Promise<void> {
  const online = new Set(liveHub.connected().map(actor => actor.id))
  const ids = [...new Set(recipients.filter(id => online.has(id)))]
  if (!ids.length) return
  const rows = await db.select({ userId: chats.createdBy, chatId: chats.id }).from(chats)
    .where(and(eq(chats.kind, 'summaries'), inArray(chats.createdBy, ids)))
  for (const { userId, chatId } of rows) liveHub.publish([userId], { type: 'chat.changed', chatId })
}
