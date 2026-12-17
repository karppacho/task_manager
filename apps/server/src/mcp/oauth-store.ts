import { createHash, timingSafeEqual } from 'node:crypto'
import type { AdminRight, Role } from '@task-manager/shared/model'
import { and, eq, gt, isNull, or, lt } from 'drizzle-orm'
import { generateToken, hashToken } from '../auth'
import type { Db } from '../db/client'
import { oauthClients, oauthCodes, oauthRequests, oauthTokens, units, users, type User } from '../db/schema'
import { lockActiveUser, type Tx } from '../modules/auth/service'
import { actorColumns, actorFields } from '../modules/rights/actor'
import type { McpCredential } from './credential'

export const CODE_TTL_MS = 5 * 60 * 1000
export const REQUEST_TTL_MS = 10 * 60 * 1000
export const ACCESS_TTL_MS = 60 * 60 * 1000
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Tokens of `npm run mcp:token` (Claude Code and other clients that take a header). */
export const CLI_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000
const LAST_USED_STEP_MS = 5 * 60 * 1000

export const SCOPE = 'tasks'
/** The pseudo-client the console tokens belong to. */
export const CLI_CLIENT_ID = 'task-manager-console'

export interface McpActor {
  id: string
  role: Role
  isAdmin: boolean
  /** The admin rights in effect, read on every call like the session's (modules/rights/actor.ts). */
  rights: readonly AdminRight[]
  /** Which assistant acts («Claude», «ChatGPT»): shown in the task history as «через …». */
  via: string
  credential: McpCredential
}

/** The assistant's name for the history from the registered client_name; console tokens are just «нейросеть». */
export function assistantName(client: { clientId: string; name: string }): string {
  if (client.clientId === CLI_CLIENT_ID) return 'нейросеть'
  if (/chatgpt|openai/i.test(client.name)) return 'ChatGPT'
  if (/claude/i.test(client.name)) return 'Claude'
  return client.name.trim().slice(0, 40) || 'нейросеть'
}

/** RFC 7636 S256: base64url(sha256(verifier)) must equal the stored challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}

/** Loopback hosts may use plain http (native apps, Claude Code, MCP Inspector); everything else needs https. */
export function isAllowedRedirectUri(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.hash || url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

export interface IssuedTokens {
  accessToken: string
  refreshToken: string | null
  expiresIn: number
  scope: string
}

/**
 * A new access token (and a refresh token unless `refresh` is false). Only hashes reach the database. Meant to run in a
 * transaction that holds the person (lockActiveUser): otherwise a block that lands meanwhile cannot cut what is written here.
 */
export async function issueTokens(
  db: Db | Tx,
  grant: { clientRowId: string; userId: string; scope: string | null; authorizedAt?: Date },
  options: { refresh?: boolean; accessTtlMs?: number } = {},
  now: Date = new Date(),
): Promise<IssuedTokens> {
  const accessTtl = options.accessTtlMs ?? ACCESS_TTL_MS
  const accessToken = generateToken()
  const refreshToken = options.refresh === false ? null : generateToken()
  const base = { clientId: grant.clientRowId, userId: grant.userId, scope: grant.scope, authorizedAt: grant.authorizedAt ?? now }
  const rows: (typeof oauthTokens.$inferInsert)[] = [{ ...base, tokenHash: hashToken(accessToken), kind: 'access' as const, expiresAt: new Date(now.getTime() + accessTtl) }]
  if (refreshToken) {
    rows.push({ ...base, tokenHash: hashToken(refreshToken), kind: 'refresh' as const, expiresAt: new Date(now.getTime() + REFRESH_TTL_MS) })
  }
  await db.insert(oauthTokens).values(rows)
  return { accessToken, refreshToken, expiresIn: Math.floor(accessTtl / 1000), scope: grant.scope ?? SCOPE }
}

/** The signed-in person behind a Bearer access token, or null (unknown, revoked, expired, user disabled). */
export async function authenticateAccessToken(db: Db, token: string, now: Date = new Date()): Promise<McpActor | null> {
  const [row] = await db
    .select({
      tokenId: oauthTokens.id,
      clientRowId: oauthTokens.clientId,
      ...actorColumns,
      lastUsedAt: oauthTokens.lastUsedAt,
      clientId: oauthClients.clientId,
      clientName: oauthClients.name,
    })
    .from(oauthTokens)
    .innerJoin(users, eq(users.id, oauthTokens.userId))
    .leftJoin(units, eq(units.id, users.unitId))
    .innerJoin(oauthClients, eq(oauthClients.id, oauthTokens.clientId))
    .where(
      and(
        eq(oauthTokens.tokenHash, hashToken(token)),
        eq(oauthTokens.kind, 'access'),
        isNull(oauthTokens.revokedAt),
        gt(oauthTokens.expiresAt, now),
        isNull(users.disabledAt),
      ),
    )
    .limit(1)
  if (!row) return null
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_STEP_MS) {
    await db.update(oauthTokens).set({ lastUsedAt: now }).where(eq(oauthTokens.id, row.tokenId))
  }
  return { ...actorFields(row), via: assistantName({ clientId: row.clientId, name: row.clientName }),
    credential: { kind: 'mcp', tokenId: row.tokenId, clientId: row.clientRowId } }
}

/**
 * Whose unspent code this is, read without taking its row: the person's row has to be locked before the code row is written
 * (lockActiveUser says why), and the code is the only thing that names the person.
 */
export async function codeOwner(db: Db | Tx, code: string, now: Date = new Date()): Promise<string | null> {
  const [row] = await db
    .select({ userId: oauthCodes.userId })
    .from(oauthCodes)
    .where(and(eq(oauthCodes.codeHash, hashToken(code)), isNull(oauthCodes.usedAt), gt(oauthCodes.expiresAt, now)))
    .limit(1)
  return row?.userId ?? null
}

/** Whose live refresh token this is; read without taking its row, like codeOwner. */
export async function refreshTokenOwner(db: Db | Tx, token: string, now: Date = new Date()): Promise<string | null> {
  const [row] = await db
    .select({ userId: oauthTokens.userId })
    .from(oauthTokens)
    .where(and(eq(oauthTokens.tokenHash, hashToken(token)), eq(oauthTokens.kind, 'refresh'), isNull(oauthTokens.revokedAt), gt(oauthTokens.expiresAt, now)))
    .limit(1)
  return row?.userId ?? null
}

/** Consumes an authorization code exactly once; null when unknown, used or expired. After codeOwner and lockActiveUser, in one transaction. */
export async function consumeCode(db: Db | Tx, code: string, now: Date = new Date()) {
  const [row] = await db
    .update(oauthCodes)
    .set({ usedAt: now })
    .where(and(eq(oauthCodes.codeHash, hashToken(code)), isNull(oauthCodes.usedAt), gt(oauthCodes.expiresAt, now)))
    .returning()
  return row ?? null
}

/**
 * Rotates a refresh token: the old one is revoked atomically (so it works once), null when unusable. After refreshTokenOwner and
 * lockActiveUser, in one transaction.
 */
export async function consumeRefreshToken(db: Db | Tx, token: string, now: Date = new Date()) {
  const [row] = await db
    .update(oauthTokens)
    .set({ revokedAt: now, lastUsedAt: now })
    .where(
      and(eq(oauthTokens.tokenHash, hashToken(token)), eq(oauthTokens.kind, 'refresh'), isNull(oauthTokens.revokedAt), gt(oauthTokens.expiresAt, now)),
    )
    .returning()
  return row ?? null
}

/** RFC 7009: revokes the given token; a refresh token takes the whole connection (user + client) with it. */
export async function revokeToken(db: Db, token: string, clientRowId: string, now: Date = new Date()): Promise<void> {
  const [row] = await db
    .select()
    .from(oauthTokens)
    .where(and(eq(oauthTokens.tokenHash, hashToken(token)), eq(oauthTokens.clientId, clientRowId)))
    .limit(1)
  if (!row) return
  if (row.kind === 'refresh') await revokeConnection(db, row.userId, row.clientId, now)
  else await db.update(oauthTokens).set({ revokedAt: now }).where(and(eq(oauthTokens.id, row.id), isNull(oauthTokens.revokedAt)))
}

/** Every live token of one assistant for one person; returns how many were revoked. */
export async function revokeConnection(db: Db, userId: string, clientRowId: string, now: Date = new Date()): Promise<number> {
  const revoked = await db
    .update(oauthTokens)
    .set({ revokedAt: now })
    .where(and(eq(oauthTokens.userId, userId), eq(oauthTokens.clientId, clientRowId), isNull(oauthTokens.revokedAt)))
    .returning({ id: oauthTokens.id })
  return revoked.length
}

/** Finds or creates the pseudo-client of console tokens. */
export async function consoleClient(db: Db) {
  await db
    .insert(oauthClients)
    .values({ clientId: CLI_CLIENT_ID, name: 'Токен из консоли', redirectUris: [], metadata: {} })
    .onConflictDoNothing()
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, CLI_CLIENT_ID)).limit(1)
  return row!
}

/**
 * `npm run mcp:token`: a long-lived token for the active person with this login; undefined when there is none. The person's row
 * is locked while the token is written (lockActiveUser): a block that lands meanwhile either cuts the token or finds it never written.
 */
export async function issueConsoleToken(db: Db, login: string, now: Date = new Date()): Promise<{ user: User; tokens: IssuedTokens } | undefined> {
  const client = await consoleClient(db)
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.login, login.toLowerCase()), isNull(users.disabledAt)))
      .limit(1)
    const user = found && (await lockActiveUser(tx, found.id))
    if (!user) return undefined
    const tokens = await issueTokens(tx, { clientRowId: client.id, userId: user.id, scope: null }, { refresh: false, accessTtlMs: CLI_TOKEN_TTL_MS }, now)
    return { user, tokens }
  })
}

/** Housekeeping: drops dead codes and tokens (called now and then, cheap). */
export async function purgeExpired(db: Db, now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  await db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, cutoff))
  await db.delete(oauthRequests).where(lt(oauthRequests.expiresAt, cutoff))
  await db.delete(oauthTokens).where(or(lt(oauthTokens.expiresAt, cutoff), lt(oauthTokens.revokedAt, cutoff)))
}
