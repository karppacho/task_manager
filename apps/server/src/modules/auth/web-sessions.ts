import { and, eq, isNull } from 'drizzle-orm'
import { pushSubscriptions, sessions, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { Conn } from '../tasks/repository'
import type { Tx } from './service'
import { hasCurrentWebAccess } from './web-refresh'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Recheck a browser actor after acquiring the user's row lock, before operational writes. Call inside the caller's
 * transaction, after its structure lock and before task locks. A reset holds FOR UPDATE until commit, so an old browser
 * operation either completes before it or sees its session gone. KEY SHARE allows ordinary non-key profile updates.
 * Actors without a sessionId are MCP actors; web-session revocation does not revoke their separate credentials.
 */
export async function assertLiveWebSession(conn: Conn, actor: { id: string }): Promise<void> {
  if (!('sessionId' in actor)) return
  const sessionId = actor.sessionId
  if (typeof sessionId !== 'string' || !UUID.test(sessionId) || !UUID.test(actor.id)) throw apiError(401, 'unauthorized')
  const [user] = await conn.select({ id: users.id }).from(users)
    .where(and(eq(users.id, actor.id), isNull(users.disabledAt))).for('key share')
  if (!user) throw apiError(401, 'unauthorized')
  const webTokenId = 'webTokenId' in actor ? actor.webTokenId : undefined
  if (webTokenId !== undefined && (typeof webTokenId !== 'string' || !UUID.test(webTokenId))) throw apiError(401, 'unauthorized')
  if (!await hasCurrentWebAccess(conn, { id: actor.id, sessionId, webTokenId })) throw apiError(401, 'unauthorized')
}

/**
 * The common web-only revocation boundary (optionally one session for single-device logout). The caller must hold this user's row FOR UPDATE in this same transaction;
 * session issuance takes that lock too. No password, second factor, Telegram or MCP credential is changed.
 * Close these exact live-session IDs only after commit, preserving a successful new sign-in after the revocation.
 */
export async function closeWebSessions(tx: Tx, userId: string, sessionId?: string): Promise<string[]> {
  const removed = await tx.delete(sessions)
    .where(and(eq(sessions.userId, userId), sessionId === undefined ? undefined : eq(sessions.id, sessionId)))
    .returning({ id: sessions.id })
  // A single-device logout retains its existing push behavior; all-device revocation removes every subscription.
  if (sessionId === undefined) await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))
  return removed.map((row) => row.id)
}
