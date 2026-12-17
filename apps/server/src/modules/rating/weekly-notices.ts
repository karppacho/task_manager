import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { messages, notifications, weeklyRatingPublications } from '../../db/schema'
import { loadOrg } from '../org/org'
import type { Conn } from '../tasks/repository'

/** Apply before pagination and COUNT so a missing publication never consumes a row or a badge. */
export async function visibleWeeklyNotices(conn: Conn, userIds: readonly string[]): Promise<SQL> {
  const org = await loadOrg(conn)
  const viewers = [...new Set(userIds)]
  const directions = viewers.flatMap(id => {
    const root = org.directionRootOf(id)
    return root ? [sql`WHEN ${id}::uuid THEN ${root}::text`] : []
  })
  const key = directions.length ? sql`CASE ${notifications.userId} ${sql.join(directions, sql` `)} ELSE 'company' END` : sql`'company'`
  return sql`(${notifications.event} <> 'top_five' OR EXISTS (
    SELECT 1 FROM ${weeklyRatingPublications} WHERE ${weeklyRatingPublications.weekFrom}::text = ${notifications.payload}->>'from'
    AND ${weeklyRatingPublications.audienceKey} = ${key}
  ))`
}

/** Stored notifications predate a possible transfer. Resolve result text for the current audience
 * before showing the bell or delivering a queued notification. Ordinary notifications pass through. */
export async function weeklyNoticeBodies(conn: Conn, rows: readonly { userId: string; payload: Record<string, unknown> }[]): Promise<(userId: string, payload: Record<string, unknown>) => string | null | undefined> {
  const weeks = [...new Set(rows.filter(row => row.payload.event === 'top_five' && typeof row.payload.from === 'string').map(row => row.payload.from as string))]
  if (!weeks.length) return (_id, payload) => payload.event === 'top_five' ? null : undefined
  const org = await loadOrg(conn)
  const copies = await conn.select({ body: messages.body, payload: messages.payload }).from(messages)
    .where(and(eq(messages.kind, 'top_five'), inArray(sql<string>`${messages.payload}->>'from'`, weeks)))
    .orderBy(messages.createdAt, messages.id)
  const bodies = new Map<string, string>()
  for (const copy of copies) {
    const key = `${copy.payload?.from}|${copy.payload?.audienceKey ?? 'company'}`
    if (!bodies.has(key)) bodies.set(key, copy.body)
  }
  return (userId, payload) => payload.event === 'top_five'
    ? bodies.get(`${payload.from}|${org.directionRootOf(userId) ?? 'company'}`) ?? null
    : undefined
}
