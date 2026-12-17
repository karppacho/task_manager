import { z } from 'zod'
import type { TaskAttentionDto } from './task-review'

/** A server cursor preserves PostgreSQL microseconds and breaks ties with the immutable event ID. */
const AttentionCursor = z.string().max(80).refine((value) => {
  const [at, id, ...rest] = value.split('|')
  if (!at || !id || rest.length || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) || !z.uuid().safeParse(id).success) return false
  const parsed = new Date(at)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === `${at.slice(0, 23)}Z`
}, 'Неверное начало страницы событий')

export const TaskAttentionPageQuery = z.object({
  before: AttentionCursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
}).strict()
export type TaskAttentionPageQuery = z.infer<typeof TaskAttentionPageQuery>

/** Reading a page never acknowledges its events. */
export interface TaskAttentionPage {
  items: TaskAttentionDto[]
  nextCursor: string | null
}

/** Complete per-task data for sorting, independent of the event page size. */
export interface TaskAttentionSummary {
  tasks: { taskId: string; unseenCount: number; latest: TaskAttentionDto }[]
}

/** Only previously unseen, owned and currently accessible IDs actually changed by this request. */
export interface TaskAttentionAckResponse {
  eventIds: string[]
}

/** Discussion content and files stay in messages/attachments, including after edit or deletion. */
export interface TaskCommentPayload {
  messageId: string
}
