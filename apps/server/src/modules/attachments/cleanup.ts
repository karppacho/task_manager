import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { fileCleanupOutbox } from '../../db/schema'
import type { FileStorage } from '../../storage'
import type { Conn } from '../tasks/repository'
import { deleteStored } from './preview'

/** Call in the transaction that removes metadata; re-enqueue invalidates any earlier in-flight acknowledgement. */
export async function enqueueFileCleanup(conn: Conn, keys: readonly string[]): Promise<void> {
  for (const storageKey of new Set(keys)) await conn.insert(fileCleanupOutbox).values({ storageKey }).onConflictDoUpdate({
    target: fileCleanupOutbox.storageKey,
    set: { nextAttemptAt: sql`clock_timestamp()`, leaseUntil: null, leaseToken: null },
  })
}

/** No transaction/advisory lock spans storage IO. Multiple workers and expired leases are safe. */
export async function drainFileCleanup(db: Db, storage: FileStorage, now?: Date, limit = 100): Promise<number> {
  const token = randomUUID()
  // Queue timestamps have PostgreSQL microsecond precision. A JS timestamp sampled before enqueue (or rounded to ms)
  // must not postpone an immediate cleanup; explicit clocks are only for a deliberate retry-time simulation.
  const instant = now ? sql`${now}::timestamptz` : sql`clock_timestamp()`
  const jobs = await db.transaction(async (tx) => {
    const claimed = await tx.execute<{ storage_key: string; attempts: number }>(sql`UPDATE ${fileCleanupOutbox}
      SET lease_token=${token}::uuid, lease_until=${instant} + interval '60 seconds'
      WHERE storage_key IN (SELECT storage_key FROM ${fileCleanupOutbox}
        WHERE next_attempt_at <= ${instant} AND (lease_until IS NULL OR lease_until <= ${instant})
        ORDER BY next_attempt_at,storage_key FOR UPDATE SKIP LOCKED LIMIT ${limit})
      RETURNING storage_key, attempts`)
    return claimed.rows
  })
  for (const job of jobs) {
    const mine = and(eq(fileCleanupOutbox.storageKey, job.storage_key), eq(fileCleanupOutbox.leaseToken, token))
    try {
      await deleteStored(storage, job.storage_key)
      await db.delete(fileCleanupOutbox).where(mine)
    } catch {
      const retryMs = Math.min(3_600_000, 1000 * 2 ** Math.min(job.attempts, 12))
      await db.update(fileCleanupOutbox).set({ attempts: sql`${fileCleanupOutbox.attempts}+1`, nextAttemptAt: sql`${instant} + ${retryMs} * interval '1 millisecond'`, leaseUntil: null, leaseToken: null }).where(mine)
    }
  }
  return jobs.length
}

/** App-owned background attempt; shutdown waits for its own IO. Durable rows handle crashes/restarts. */
export class FileCleanupWorker {
  private running: Promise<void> | undefined
  private closed = false
  constructor(private readonly db: Db, private readonly storage: FileStorage, private readonly warn: (error: unknown) => void) {}
  kick(): void {
    if (this.closed || this.running) return
    this.running = drainFileCleanup(this.db, this.storage, undefined, 20).then(() => {}, this.warn).finally(() => { this.running = undefined })
  }
  async close(): Promise<void> { this.closed = true; await this.running }
}
