import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { inArray, sql } from 'drizzle-orm'
import { mcpRequests, taskTombstones } from '../db/schema'
import type { Conn } from '../modules/tasks/repository'

/** Includes UUIDs embedded in text/URLs, not only structuredContent.task.id. */
export function resultUuids(value: unknown): string[] {
  return [...new Set((JSON.stringify(value)?.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi) ?? []).map((id) => id.toLowerCase()))]
}
export function removedReceipt(): CallToolResult {
  return { content: [{ type: 'text', text: 'Действие уже выполнено. Связанные данные удалены, повторное действие не выполняется.' }],
    structuredContent: { repeated: true, removed: true } }
}
export function executedReceipt(): CallToolResult {
  return { content: [{ type: 'text', text: 'Действие выполнено раньше. Полный ответ больше не хранится; повторное действие не выполняется.' }],
    structuredContent: { repeated: true } }
}
/** Caller holds the organization lifecycle lock, so deletion and late finalization are linearized. */
export async function sanitizeReceipt(conn: Conn, result: CallToolResult, references: readonly string[] = []): Promise<{ result: CallToolResult; removed: boolean }> {
  const ids = [...new Set([...resultUuids(result), ...references])]
  if (!ids.length) return { result, removed: false }
  const found = await conn.select({ id: taskTombstones.taskId }).from(taskTombstones).where(inArray(taskTombstones.taskId, ids)).limit(1)
  return found.length ? { result: removedReceipt(), removed: true } : { result, removed: false }
}
/** Replace the whole envelope, including text. Pending calls are protected by their late finalizer instead. */
export async function redactReceipts(conn: Conn, ids: readonly string[]): Promise<void> {
  if (!ids.length) return
  await conn.execute(sql`UPDATE ${mcpRequests} SET result=${JSON.stringify(removedReceipt())}::jsonb, redacted_at=clock_timestamp()
    WHERE EXISTS (SELECT 1 FROM unnest(${sql.param([...ids])}::text[]) AS gone(id)
      WHERE gone.id::uuid=ANY(task_ids) OR strpos(lower(result::text),gone.id)>0)`)
}
