import type { Org, TopFivePayload } from '@task-manager/shared/model'
import { and, desc, eq, gt, lte } from 'drizzle-orm'
import { weeklyRatingPublications } from '../../db/schema'
import { loadOrg } from '../org/org'
import type { Conn } from '../tasks/repository'

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** One authoritative weekly snapshot supplies every avatar, including both reasons for the same winner. */
export async function currentAwards(conn: Conn, viewerId: string, now: Date, org?: Org): Promise<{ publishedAt: string; expiresAt: string; result: TopFivePayload } | null> {
  if ('$client' in conn) return conn.transaction(tx => currentAwards(tx, viewerId, now), { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const key = (org ?? await loadOrg(conn)).directionRootOf(viewerId) ?? 'company'
  const [row] = await conn.select().from(weeklyRatingPublications)
    .where(and(eq(weeklyRatingPublications.audienceKey, key), gt(weeklyRatingPublications.publishedAt, new Date(now.getTime() - WEEK_MS)), lte(weeklyRatingPublications.publishedAt, now)))
    .orderBy(desc(weeklyRatingPublications.publishedAt)).limit(1)
  return row ? { publishedAt: row.publishedAt.toISOString(), expiresAt: new Date(row.publishedAt.getTime() + WEEK_MS).toISOString(), result: row.payload } : null
}
