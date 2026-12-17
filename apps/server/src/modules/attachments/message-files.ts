import type { AttachmentDto } from '@task-manager/shared/model'
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { attachments, messages, type Attachment } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { FileStorage } from '../../storage'
import type { Conn } from '../tasks/repository'
import type { Db } from '../../db/client'
import { PREVIEW_TYPES } from './files'
import { drainFileCleanup, enqueueFileCleanup } from './cleanup'
import { lockStructure } from '../org/locks'

/** A chat file uploaded but not sent within this long is removed (row and object). */
export const UNSENT_FILE_TTL_HOURS = 24

const SWEEP_BATCH = 100

export function toAttachmentDto(row: Attachment): AttachmentDto {
  return {
    id: row.id,
    taskId: row.taskId,
    messageId: row.messageId,
    fileName: row.fileName,
    sizeBytes: row.sizeBytes,
    mime: row.mime,
    uploadedBy: row.uploadedBy,
    createdAt: row.createdAt.toISOString(),
    url: `/api/attachments/${row.id}`,
    // Pictures only; the address opens for whoever may open the file itself (routes.ts).
    previewUrl: PREVIEW_TYPES.has(row.mime) ? `/api/attachments/${row.id}/preview` : null,
  }
}

export interface LinkFilesInput {
  actorId: string
  /** The chat the message goes to: the files must have been uploaded there. */
  chatKey: string
  messageId: string
  attachmentIds: string[]
}

/**
 * Joins files uploaded with POST /chats/:chatKey/files to a new message, inside the transaction that
 * inserts it. Only the uploader's own unsent files of that chat qualify; anything else is a 400.
 */
export async function linkMessageAttachments(conn: Conn, input: LinkFilesInput): Promise<void> {
  const ids = [...new Set(input.attachmentIds)]
  if (ids.length === 0) return
  const found = await conn
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, ids),
        eq(attachments.uploadedBy, input.actorId),
        isNull(attachments.messageId),
        eq(attachments.chatKey, input.chatKey),
      ),
    )
    .for('update')
  if (found.length !== ids.length) throw apiError(400, 'validation', { message: 'Файл не найден или уже отправлен' })
  await conn.update(attachments).set({ messageId: input.messageId }).where(inArray(attachments.id, ids))
  // Uploads finish independently; their timestamps cannot represent the sender's selection order.
  // Keep the order in the same transaction as the message and links, preserving any other internal fields.
  await conn.update(messages).set({
    payload: sql`coalesce(${messages.payload}, '{}'::jsonb) || ${JSON.stringify({ attachment_order: ids })}::jsonb`,
  }).where(and(eq(messages.id, input.messageId), isNull(messages.kind)))
}

/** Files in the sender's order; old messages without it fall back to createdAt/id. Messages without files are absent. */
export async function loadMessageAttachments(conn: Conn, messageIds: string[]): Promise<Map<string, AttachmentDto[]>> {
  const result = new Map<string, AttachmentDto[]>()
  const orders = new Map<string, Map<string, number>>()
  if (messageIds.length === 0) return result
  const rows = await conn
    .select({ file: attachments, payload: messages.payload })
    .from(attachments)
    .innerJoin(messages, eq(messages.id, attachments.messageId))
    .where(inArray(attachments.messageId, messageIds))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
  for (const { file: row, payload } of rows) {
    const list = result.get(row.messageId!) ?? []
    list.push(toAttachmentDto(row))
    result.set(row.messageId!, list)
    if (!orders.has(row.messageId!)) {
      const rank = new Map<string, number>()
      const order = payload?.attachment_order
      if (Array.isArray(order)) order.forEach((id, index) => {
        if (typeof id === 'string' && !rank.has(id)) rank.set(id, index)
      })
      orders.set(row.messageId!, rank)
    }
  }
  for (const [messageId, files] of result) {
    const rank = orders.get(messageId)!
    // Stable sort keeps the fallback order for missing/old metadata and any unlisted legacy files.
    files.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
  }
  return result
}

/** Removes chat files left unsent for UNSENT_FILE_TTL_HOURS; the scheduler calls it every tick. Returns how many went. */
export async function sweepUnsentChatFiles(db: Db, storage: FileStorage, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - UNSENT_FILE_TTL_HOURS * 3_600_000)
  let removed = 0
  for (;;) {
    const count = await db.transaction(async (conn) => {
      await lockStructure(conn, 'read')
      const stale = await conn
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(isNull(attachments.messageId), isNotNull(attachments.chatKey), lt(attachments.createdAt, cutoff)))
        .orderBy(asc(attachments.createdAt))
        .limit(SWEEP_BATCH)
      if (stale.length === 0) return 0
      // Re-check message_id: a file may have been sent since the select.
      const gone = await conn
        .delete(attachments)
        .where(and(inArray(attachments.id, stale.map((row) => row.id)), isNull(attachments.messageId)))
        .returning({ storageKey: attachments.storageKey })
      await enqueueFileCleanup(conn, gone.map((row) => row.storageKey))
      return gone.length
    })
    removed += count
    if (count < SWEEP_BATCH) break
  }
  await drainFileCleanup(db, storage)
  return removed
}
