import { and, eq, lt } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { managerSummaryClock } from '../../db/schema'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { buildManagerSummaries } from './content'
import { publishManagerSummaries, storeManagerSummaries } from './delivery'
import { latestSummaryEvening, nextManagerSummaryWindows } from './periods'

/** Catch up one scheduled day per tick. Delivery and the checkpoint commit or roll back together. */
export async function sendDueManagerSummaries(db: Db, now: Date): Promise<void> {
  const through = latestSummaryEvening(now)
  const committed = await db.transaction(async tx => {
    const [clock] = await tx.select().from(managerSummaryClock)
      .where(and(eq(managerSummaryClock.id, 1), lt(managerSummaryClock.lastCheckedAt, through)))
      .for('update', { skipLocked: true })
    if (!clock) return []

    const windows = nextManagerSummaryWindows(clock.lastCheckedAt, through)
    const recipients = new Set<string>()
    if (windows.length) {
      // Task writers take the shared lock before timestamping completion and hold it through commit.
      // Wait for earlier writes; READ COMMITTED lets the following queries see what just committed.
      await lockStructure(tx, 'write')
      const org = await loadOrg(tx)
      for (const window of windows) {
        const summaries = await buildManagerSummaries(tx, org, window)
        for (const id of await storeManagerSummaries(tx, summaries)) recipients.add(id)
      }
    }
    // If there's more backlog, the next tick resumes just after the day that actually committed.
    await tx.update(managerSummaryClock).set({ lastCheckedAt: windows[0]?.scheduledAt ?? through }).where(eq(managerSummaryClock.id, 1))
    return [...recipients]
  }, { isolationLevel: 'read committed' })

  if (committed.length) await publishManagerSummaries(db, committed)
}
