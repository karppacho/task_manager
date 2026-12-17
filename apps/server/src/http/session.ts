import { AUTH_COOKIE_STATE_HEADER, hasRight, type AdminRight, type Role } from '@task-manager/shared/model'
import { and, eq, gt, isNotNull, isNull } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { hashToken } from '../auth'
import type { Db } from '../db/client'
import { sessions, units, users, webSessionTokens } from '../db/schema'
import { actorColumns, actorFields } from '../modules/rights/actor'
import type { WebSessionCredentials } from '../modules/auth/web-refresh'
import { apiError, missingSessionError } from './errors'

export const SESSION_COOKIE = 'tm_session'
export const REFRESH_COOKIE = 'tm_refresh'
const REFRESH_COOKIE_PATH = '/api/auth'
const LAST_SEEN_STEP_MS = 5 * 60 * 1000
const SESSION_START_PATH = /^\/api\/(auth\/(verify|password\/[^/]+|password-recovery\/confirm)|invites\/[^/]+\/accept)$/
const issuedCookies = new WeakSet<FastifyReply>()

/** Only our cookie writers can assert issuance; request headers and error status are never evidence. */
export function installAuthCookieProof(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply) => {
    if (request.method === 'POST' && SESSION_START_PATH.test(request.url.split('?')[0]!)) {
      reply.header(AUTH_COOKIE_STATE_HEADER, issuedCookies.has(reply) ? 'issued' : 'unchanged')
    }
  })
}

function markCookieIssued(reply: FastifyReply): void {
  issuedCookies.add(reply)
  // Also covers a later onSend hook issuing cookies after the central proof hook already ran.
  if (reply.hasHeader(AUTH_COOKIE_STATE_HEADER)) reply.header(AUTH_COOKIE_STATE_HEADER, 'issued')
}

/** Who is making the request, resolved from the session cookie, with the admin rights in effect right now. */
export interface RequestActor {
  id: string
  role: Role
  isAdmin: boolean
  rights: readonly AdminRight[]
  sessionId: string
  /** Server-private access generation, carried through guarded writes; absent only for legacy sessions. */
  webTokenId?: string
}

declare module 'fastify' {
  interface FastifyRequest {
    actor: RequestActor | null
  }
}

/**
 * Resolves access only, never refresh. Old cookies keep their original absolute lifetime until lazily upgraded.
 * Every new generation expires after 15 minutes independently of the stable family's 30-day absolute lifetime.
 */
export function installSessionAuth(app: FastifyInstance, db: Db): void {
  installAuthCookieProof(app)
  app.decorateRequest('actor', null)
  app.addHook('onRequest', async (request) => {
    request.actor = null
    if (!request.url.startsWith('/api/')) return
    const token = request.cookies[SESSION_COOKIE]
    if (!token) return
    const now = new Date()
    const [modern] = await db
      .select({ sessionId: sessions.id, webTokenId: webSessionTokens.id, lastSeenAt: sessions.lastSeenAt, ...actorColumns })
      .from(webSessionTokens)
      .innerJoin(sessions, eq(sessions.id, webSessionTokens.sessionId))
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(units, eq(units.id, users.unitId))
      .where(and(eq(webSessionTokens.accessTokenHash, hashToken(token)), gt(webSessionTokens.accessExpiresAt, now),
        gt(sessions.expiresAt, now), isNotNull(sessions.refreshStartedAt), isNull(users.disabledAt)))
      .limit(1)
    const [legacy] = modern ? [] : await db
      .select({ sessionId: sessions.id, lastSeenAt: sessions.lastSeenAt, ...actorColumns })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(units, eq(units.id, users.unitId))
      .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.refreshStartedAt), gt(sessions.expiresAt, now), isNull(users.disabledAt)))
      .limit(1)
    const row = modern ?? legacy
    if (!row) return
    const { lastSeenAt, sessionId } = row
    request.actor = { ...actorFields(row), sessionId, ...(modern ? { webTokenId: modern.webTokenId } : {}) }
    // Activity for the sessions list; written at most every few minutes, not on every request.
    if (now.getTime() - lastSeenAt.getTime() > LAST_SEEN_STEP_MS) {
      await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.sessionId))
    }
  })
}

export function requireActor(request: FastifyRequest): RequestActor {
  if (!request.actor) throw missingSessionError()
  return request.actor
}

/** The request's actor when they hold `right` (rights.ts; the owner and administrators hold every right), else 403. */
export function requireRight(request: FastifyRequest, right: AdminRight): RequestActor {
  const actor = requireActor(request)
  if (!hasRight(actor, right)) throw apiError(403, 'forbidden')
  return actor
}

export function setSessionCookie(reply: FastifyReply, credentials: WebSessionCredentials, secure: boolean): void {
  markCookieIssued(reply)
  const now = Date.now()
  const options = { httpOnly: true, sameSite: 'lax' as const, secure }
  reply.header('Cache-Control', 'no-store')
  reply.setCookie(SESSION_COOKIE, credentials.accessToken, {
    path: '/',
    ...options,
    maxAge: Math.max(0, Math.floor((credentials.accessExpiresAt.getTime() - now) / 1000)),
    expires: credentials.accessExpiresAt,
  })
  reply.setCookie(REFRESH_COOKIE, credentials.refreshToken, {
    path: REFRESH_COOKIE_PATH,
    ...options,
    maxAge: Math.max(0, Math.floor((credentials.expiresAt.getTime() - now) / 1000)),
    expires: credentials.expiresAt,
  })
}

export function clearSessionCookie(reply: FastifyReply): void {
  markCookieIssued(reply)
  reply.clearCookie(SESSION_COOKIE, { path: '/' })
  reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH })
}
