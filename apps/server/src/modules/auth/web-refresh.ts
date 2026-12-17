import { randomUUID } from 'node:crypto'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { hashToken } from '../../auth'
import { WEB_ACCESS_TTL_MS, WEB_REFRESH_GRACE_MS, webTokenPair } from '../../auth/web-tokens'
import type { Db } from '../../db/client'
import { sessions, users, webSessionTokens, type Session } from '../../db/schema'
import type { RequestActor } from '../../http/session'
import type { Conn } from '../tasks/repository'
import type { Tx } from './service'
import { closeWebSessions } from './web-sessions'

export interface WebSessionCredentials {
  userId: string
  sessionId: string
  webTokenId: string
  accessToken: string
  refreshToken: string
  accessExpiresAt: Date
  expiresAt: Date
}

type Generation = typeof webSessionTokens.$inferSelect
type Candidate = { sessionId: string; userId: string; tokenId?: string }
type Cookies = { refreshToken?: string; legacyToken?: string; expectedUserId?: string; expectedSessionId?: string }
export type RefreshResult =
  | { kind: 'refreshed'; credentials: WebSessionCredentials }
  | { kind: 'unauthorized'; removedSessionIds: string[] }

function credentials(row: Generation, family: Session, key: Buffer): WebSessionCredentials {
  return { userId: family.userId, sessionId: family.id, webTokenId: row.id, ...webTokenPair(row.id, key), accessExpiresAt: row.accessExpiresAt, expiresAt: family.expiresAt }
}

/** The caller holds this user's row FOR UPDATE. The stable family, not a token generation, owns WS and push identity. */
export async function issueWebGeneration(tx: Tx, family: Session, generation: number, key: Buffer, now: Date): Promise<WebSessionCredentials> {
  const id = randomUUID()
  const pair = webTokenPair(id, key)
  const [row] = await tx.insert(webSessionTokens).values({
    id, sessionId: family.id, generation,
    refreshTokenHash: hashToken(pair.refreshToken), accessTokenHash: hashToken(pair.accessToken),
    createdAt: now, accessExpiresAt: new Date(Math.min(now.getTime() + WEB_ACCESS_TTL_MS, family.expiresAt.getTime())),
  }).returning()
  return credentials(row!, family, key)
}

async function candidate(conn: Conn, cookies: Cookies): Promise<Candidate | undefined> {
  if (cookies.refreshToken !== undefined) {
    const [row] = await conn.select({ sessionId: sessions.id, userId: sessions.userId, tokenId: webSessionTokens.id })
      .from(webSessionTokens).innerJoin(sessions, eq(sessions.id, webSessionTokens.sessionId))
      .where(eq(webSessionTokens.refreshTokenHash, hashToken(cookies.refreshToken))).limit(1)
    return row
  }
  if (!cookies.legacyToken) return undefined
  // Retaining token_hash lets an already-dispatched legacy bootstrap repeat for 30 seconds after the upgrade.
  const [row] = await conn.select({ sessionId: sessions.id, userId: sessions.userId }).from(sessions)
    .where(eq(sessions.tokenHash, hashToken(cookies.legacyToken))).limit(1)
  return row
}

/** Include expired generations: a known access cookie must never silently exchange another family's refresh. */
async function knownAccessFamily(conn: Conn, token?: string): Promise<string | undefined> {
  if (!token) return undefined
  const hashed = hashToken(token)
  const [modern] = await conn.select({ sessionId: webSessionTokens.sessionId }).from(webSessionTokens)
    .where(eq(webSessionTokens.accessTokenHash, hashed)).limit(1)
  if (modern) return modern.sessionId
  const [legacy] = await conn.select({ sessionId: sessions.id }).from(sessions).where(eq(sessions.tokenHash, hashed)).limit(1)
  return legacy?.sessionId
}

/**
 * The user lock serializes rotation with every closeWebSessions caller and with new sign-ins. Returning a tagged failure
 * commits a reuse revocation before the route sends 401; throwing from this transaction would roll the revocation back.
 * The injected clock is read AFTER waiting for the lock, including at absolute/grace boundaries.
 */
export async function refreshWebSession(db: Db, key: Buffer, cookies: Cookies, clock = () => new Date()): Promise<RefreshResult> {
  const found = await candidate(db, cookies)
  const denied = (removedSessionIds: string[] = []): RefreshResult => ({ kind: 'unauthorized', removedSessionIds })
  if (!found) return denied()
  const knownAccess = await knownAccessFamily(db, cookies.legacyToken)
  if (knownAccess && knownAccess !== found.sessionId) return denied()
  return db.transaction(async (tx): Promise<RefreshResult> => {
    const [user] = await tx.select({ id: users.id, disabledAt: users.disabledAt }).from(users).where(eq(users.id, found.userId)).for('update')
    const now = clock()
    if (!user || user.disabledAt) return denied()
    const [family] = await tx.select().from(sessions).where(and(eq(sessions.id, found.sessionId), eq(sessions.userId, user.id)))
    if (!family || family.expiresAt <= now) return denied()
    // These are restrictions from the page/worker's current offline binding, never an authentication credential.
    if ((cookies.expectedUserId && cookies.expectedUserId !== family.userId) || (cookies.expectedSessionId && cookies.expectedSessionId !== family.id)) return denied()

    if (!found.tokenId) {
      if (!cookies.legacyToken || family.tokenHash !== hashToken(cookies.legacyToken)) return denied()
      if (family.refreshStartedAt) {
        if (now.getTime() - family.refreshStartedAt.getTime() >= WEB_REFRESH_GRACE_MS) return denied()
        const [current] = await tx.select().from(webSessionTokens).where(and(eq(webSessionTokens.sessionId, family.id), isNull(webSessionTokens.usedAt)))
        return current ? { kind: 'refreshed', credentials: credentials(current, family, key) } : denied()
      }
      await tx.update(sessions).set({ refreshStartedAt: now, lastSeenAt: now }).where(eq(sessions.id, family.id))
      return { kind: 'refreshed', credentials: await issueWebGeneration(tx, family, 0, key, now) }
    }

    const [token] = await tx.select().from(webSessionTokens).where(and(eq(webSessionTokens.id, found.tokenId), eq(webSessionTokens.sessionId, family.id)))
    if (!token || !cookies.refreshToken || token.refreshTokenHash !== hashToken(cookies.refreshToken)) return denied()
    if (token.usedAt) {
      if (now.getTime() - token.usedAt.getTime() >= WEB_REFRESH_GRACE_MS) return denied(await closeWebSessions(tx, user.id, family.id))
      const [current] = await tx.select().from(webSessionTokens).where(and(eq(webSessionTokens.sessionId, family.id), isNull(webSessionTokens.usedAt)))
      return current ? { kind: 'refreshed', credentials: credentials(current, family, key) } : denied()
    }
    await tx.update(webSessionTokens).set({ usedAt: now }).where(eq(webSessionTokens.id, token.id))
    await tx.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, family.id))
    return { kind: 'refreshed', credentials: await issueWebGeneration(tx, family, token.generation + 1, key, now) }
  })
}

/** Caller already holds the user's row lock (email claims also wait for their advisory lock before this check). */
export async function hasCurrentWebAccess(conn: Conn, actor: { id: string; sessionId: string; webTokenId?: string }, now = new Date()): Promise<boolean> {
  const [family] = await conn.select({ refreshStartedAt: sessions.refreshStartedAt }).from(sessions)
    .where(and(eq(sessions.id, actor.sessionId), eq(sessions.userId, actor.id), gt(sessions.expiresAt, now)))
  if (!family) return false
  if (!family.refreshStartedAt) return actor.webTokenId === undefined
  if (!actor.webTokenId) return false
  const [token] = await conn.select({ id: webSessionTokens.id }).from(webSessionTokens)
    .where(and(eq(webSessionTokens.id, actor.webTokenId), eq(webSessionTokens.sessionId, actor.sessionId), gt(webSessionTokens.accessExpiresAt, now)))
  return Boolean(token)
}

/** Logout proves possession without rotating or issuing any credentials, including when only refresh is still live. */
export async function revokeWebSessionByCredentials(db: Db, actor: RequestActor | null, cookies: Cookies, all: boolean, clock = () => new Date()): Promise<{ authorized: boolean; removedSessionIds: string[]; mismatched?: boolean }> {
  const presented = await candidate(db, cookies)
  const knownAccess = await knownAccessFamily(db, cookies.legacyToken)
  // A stale/mixed exchange must not revoke or clear either healthy family, even when its access cookie has expired.
  if (presented && ((actor && presented.sessionId !== actor.sessionId) || (knownAccess && presented.sessionId !== knownAccess))) {
    return { authorized: false, removedSessionIds: [], mismatched: true }
  }
  const found = actor ? { sessionId: actor.sessionId, userId: actor.id } : presented
  if (!found) return { authorized: false, removedSessionIds: [] }
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id, disabledAt: users.disabledAt }).from(users).where(eq(users.id, found.userId)).for('update')
    const now = clock()
    if (!user || user.disabledAt) return { authorized: false, removedSessionIds: [] }
    const [family] = await tx.select().from(sessions).where(and(eq(sessions.id, found.sessionId), eq(sessions.userId, user.id), gt(sessions.expiresAt, now)))
    if (!family) return { authorized: false, removedSessionIds: [] }
    let authorized = actor ? await hasCurrentWebAccess(tx, actor, now) : false
    if (!authorized && cookies.refreshToken && family.refreshStartedAt) {
      const [token] = await tx.select().from(webSessionTokens).where(and(eq(webSessionTokens.sessionId, family.id), eq(webSessionTokens.refreshTokenHash, hashToken(cookies.refreshToken))))
      // A used refresh proves logout only inside its original grace. Outside it, reuse still revokes this family, not others.
      if (token?.usedAt && now.getTime() - token.usedAt.getTime() >= WEB_REFRESH_GRACE_MS) {
        return { authorized: false, removedSessionIds: await closeWebSessions(tx, user.id, family.id) }
      }
      authorized = Boolean(token)
    }
    if (!authorized && !family.refreshStartedAt && cookies.legacyToken) authorized = family.tokenHash === hashToken(cookies.legacyToken)
    if (!authorized) return { authorized: false, removedSessionIds: [] }
    return { authorized: true, removedSessionIds: await closeWebSessions(tx, user.id, all ? undefined : family.id) }
  })
}
