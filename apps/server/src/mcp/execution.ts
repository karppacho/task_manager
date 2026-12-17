import { AsyncLocalStorage } from 'node:async_hooks'
import { and, eq, sql } from 'drizzle-orm'
import { mcpRequests } from '../db/schema'
import type { Conn } from '../modules/tasks/repository'

/** No SDK/common imports: operational writers only know the identity of the claimed idempotency key. */
export const mcpExecution = new AsyncLocalStorage<{ userId: string; key?: string; via?: string }>()
export async function recordMcpExecution(conn: Conn, taskIds: readonly string[]): Promise<void> {
  const context = mcpExecution.getStore()
  if (!context?.key) return
  await conn.update(mcpRequests).set({ executedAt: sql`coalesce(${mcpRequests.executedAt},clock_timestamp())`,
    taskIds: sql`ARRAY(SELECT DISTINCT unnest(${mcpRequests.taskIds} || ${sql.param([...taskIds])}::uuid[]))`,
  }).where(and(eq(mcpRequests.userId, context.userId), eq(mcpRequests.key, context.key)))
}
