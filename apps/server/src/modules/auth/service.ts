import type { CreateUserResponse, InviteLinkResponse, Role, UserDto } from '@task-manager/shared/model'
import { and, asc, eq, gt, isNull, lt, or, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  checkLoginThrottle,
  findMatchingRecoveryCode,
  generateToken,
  hashToken,
  inviteExpiresAt,
  sessionExpiresAt,
  throttleLookbackMs,
  verifyTotp,
  type ThrottleDecision,
} from '../../auth'
import type { Db } from '../../db/client'
import {
  invites,
  emailVerifications,
  recoveryEmails,
  loginAttempts,
  mcpKeys,
  oauthCodes,
  oauthTokens,
  offices,
  positions,
  recoveryCodes,
  sessions,
  telegramLinkCodes,
  telegramLinks,
  units,
  users,
  type Invite,
  type User,
} from '../../db/schema'
import { apiError } from '../../http/errors'
import { loadUserDto, loadUserDtoFor } from '../org/org'
import { lockStructure } from '../org/locks'
import { closeWebSessions } from './web-sessions'
import { invalidatePasswordRecovery } from './password-recovery-proofs'
import { issueWebGeneration, type WebSessionCredentials } from './web-refresh'

/** A drizzle transaction handle (same query API as Db). */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
type Executor = Db | Tx

const UNIQUE_VIOLATION = '23505'

export class OwnerExistsError extends Error {
  constructor() {
    super('Собственник уже создан')
  }
}

// One mapping and one directory for every module (modules/org).
export { loadDirectory, loadUserDto, toUserDto } from '../org/org'

export function buildInviteUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/invite/${token}`
}

// drizzle wraps driver errors in DrizzleQueryError with the pg error as `cause`.
function pgError(error: unknown): { code?: string, constraint?: string } {
  const e = error as { code?: string, constraint?: string, cause?: { code?: string, constraint?: string } } | null
  if (e?.cause?.code) return e.cause
  return e ?? {}
}

const Uuid = z.uuid()
export function isUuid(value: string): boolean {
  return Uuid.safeParse(value).success
}

// ---------- lookups ----------

export async function findUserById(db: Executor, id: string): Promise<User | undefined> {
  if (!isUuid(id)) return undefined
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1)
  return row
}

export async function findUserByLogin(db: Executor, login: string): Promise<User | undefined> {
  const [row] = await db.select().from(users).where(eq(users.login, login)).limit(1)
  return row
}

export async function findOwner(db: Executor): Promise<User | undefined> {
  const [row] = await db.select().from(users).where(eq(users.role, 'owner')).limit(1)
  return row
}

/** Rejects unknown position/unit/office ids with 400 instead of a foreign-key 500. */
export async function assertReferences(
  db: Executor,
  refs: { positionId?: string | null, unitId?: string | null, officeId?: string | null },
): Promise<void> {
  if (refs.positionId != null) {
    const ok = isUuid(refs.positionId)
      && (await db.select({ id: positions.id }).from(positions).where(eq(positions.id, refs.positionId)).limit(1)).length > 0
    if (!ok) throw apiError(400, 'validation', { message: 'Такой должности нет' })
  }
  if (refs.unitId != null) {
    const ok = isUuid(refs.unitId)
      && (await db.select({ id: units.id }).from(units).where(eq(units.id, refs.unitId)).limit(1)).length > 0
    if (!ok) throw apiError(400, 'validation', { message: 'Такого отдела нет' })
  }
  if (refs.officeId != null) {
    const ok = isUuid(refs.officeId)
      && (await db.select({ id: offices.id }).from(offices).where(eq(offices.id, refs.officeId)).limit(1)).length > 0
    if (!ok) throw apiError(400, 'validation', { message: 'Такого офиса нет' })
  }
}

/**
 * A department or an office deleted after the check above and before the write: the foreign key refuses the row. The
 * same 400 as for an unknown id, instead of a 500. (Deleting a place waits for the writes that already hold it, so a
 * person is never moved into a place that was counted and deleted; this is the answer to the write that comes after.)
 */
export function placeGone(error: unknown): ReturnType<typeof apiError> | null {
  const { code, constraint } = pgError(error)
  if (code !== '23503') return null
  if (constraint === 'users_unit_id_units_id_fk') return apiError(400, 'validation', { message: 'Такого отдела нет' })
  if (constraint === 'users_office_id_offices_id_fk') return apiError(400, 'validation', { message: 'Такого офиса нет' })
  return null
}

// ---------- users & invites ----------

export interface NewUserInput {
  login: string
  firstName: string
  lastName: string
  positionId?: string | null
  unitId?: string | null
  officeId?: string | null
  managerId?: string | null
  /** The inviter's hint for the role in the company; the person confirms it at registration. */
  jobTitle?: string
  isAdmin?: boolean
  role?: Role
}

interface InviteOptions {
  createdBy: string | null
  publicUrl: string
  now?: Date
  /** Runs first inside the transaction that writes the user: the caller's locks go here, before the row (and its references) is taken. */
  before?: (tx: Tx) => Promise<void>
  /** Runs inside the transaction that writes the user or resets their access: the admin journal entry goes in here. */
  inTransaction?: (tx: Tx, user: User) => Promise<void>
}

// Unused invites of the user are dropped: only the newest link works.
async function issueInvite(tx: Executor, userId: string, options: InviteOptions): Promise<InviteLinkResponse> {
  await tx.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt)))
  const token = generateToken()
  const expiresAt = inviteExpiresAt(options.now)
  await tx.insert(invites).values({ userId, tokenHash: hashToken(token), expiresAt, createdBy: options.createdBy })
  return { inviteUrl: buildInviteUrl(options.publicUrl, token), expiresAt: expiresAt.toISOString() }
}

/** Creates a user without credentials plus an invite link. 409 login_taken; OwnerExistsError for a second owner. */
export async function createUserWithInvite(db: Db, input: NewUserInput, options: InviteOptions): Promise<CreateUserResponse> {
  const role = input.role ?? 'member'
  try {
    return await db.transaction(async (tx) => {
      await lockStructure(tx, 'write')
      await options.before?.(tx)
      const [row] = await tx
        .insert(users)
        .values({
          login: input.login,
          firstName: input.firstName,
          lastName: input.lastName,
          role,
          positionId: input.positionId ?? null,
          unitId: input.unitId ?? null,
          officeId: input.officeId ?? null,
          managerId: role === 'owner' ? null : (input.managerId ?? null),
          jobTitle: input.jobTitle ?? '',
          // The owner is always an admin (also a DB CHECK).
          isAdmin: role === 'owner' || (input.isAdmin ?? false),
        })
        .returning()
      const link = await issueInvite(tx, row!.id, options)
      await options.inTransaction?.(tx, row!)
      const user = options.createdBy ? await loadUserDtoFor(tx, row!, options.createdBy) : await loadUserDto(tx, row!)
      return { user, ...link }
    })
  } catch (error) {
    const { code, constraint } = pgError(error)
    if (code === UNIQUE_VIOLATION && constraint === 'users_login_unique') {
      throw apiError(409, 'login_taken', { message: 'Такой логин уже занят' })
    }
    if (code === UNIQUE_VIOLATION && constraint === 'users_single_owner') throw new OwnerExistsError()
    throw error
  }
}

/**
 * Every way an account has in and out, cut at once — blocking and «Сбросить вход» both call it (security review 30.10):
 * the sessions, the pushes, Telegram (the link and a code not yet used), the tokens and keys of AI assistants with their
 * authorization codes, and the invitations not yet used. Nothing here comes back by itself: what the person had to
 * connect, they connect again. The caller adds what is its own (the blocking mark; the password and 2FA).
 */
export async function closeAllEntrances(tx: Tx, userId: string, now: Date = new Date()): Promise<void> {
  await invalidatePasswordRecovery(tx, userId, now)
  await tx.update(emailVerifications).set({ invalidatedAt: now }).where(and(eq(emailVerifications.userId, userId), isNull(emailVerifications.usedAt), isNull(emailVerifications.invalidatedAt)))
  await closeWebSessions(tx, userId)
  await tx.delete(telegramLinks).where(eq(telegramLinks.userId, userId))
  await tx.delete(telegramLinkCodes).where(eq(telegramLinkCodes.userId, userId))
  await tx.update(oauthTokens).set({ revokedAt: now }).where(and(eq(oauthTokens.userId, userId), isNull(oauthTokens.revokedAt)))
  await tx.update(mcpKeys).set({ revokedAt: now }).where(and(eq(mcpKeys.userId, userId), isNull(mcpKeys.revokedAt)))
  await tx.delete(oauthCodes).where(eq(oauthCodes.userId, userId))
  await tx.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt)))
}

/**
 * The reset itself, inside the caller's transaction (the caller has checked who may and holds the locks): clears the
 * password, TOTP and recovery codes, closes every entrance (closeAllEntrances) and issues a fresh invite. Undefined when
 * the user does not exist.
 */
export async function resetAccessInTransaction(tx: Tx, userId: string, options: InviteOptions): Promise<InviteLinkResponse | undefined> {
  const [row] = await tx
    .update(users)
    .set({ passwordHash: null, totpSecretEnc: null, totpEnabled: false, totpLastStep: null })
    .where(eq(users.id, userId))
    .returning()
  if (!row) return undefined
  // Include queued public requests before removing the old verified contact used to identify them.
  await invalidatePasswordRecovery(tx, userId)
  // A reset hands the account over anew: the previous person's verified contact must not restore it later.
  await tx.delete(recoveryEmails).where(eq(recoveryEmails.userId, userId))
  await tx.delete(emailVerifications).where(eq(emailVerifications.userId, userId))
  await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId))
  await closeAllEntrances(tx, userId)
  const link = await issueInvite(tx, userId, options)
  await options.inTransaction?.(tx, row)
  return link
}

/**
 * Password + 2FA reset: clears password, TOTP and recovery codes, closes every entrance (sessions, pushes, Telegram, the
 * tokens and keys of AI assistants) and issues a fresh invite (previous unused invites stop working). Undefined when the
 * user does not exist. The console's `create-owner --reset` comes here too.
 */
export async function resetAccessAndInvite(db: Db, userId: string, options: InviteOptions): Promise<InviteLinkResponse | undefined> {
  if (!isUuid(userId)) return undefined
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
    return resetAccessInTransaction(tx, userId, options)
  })
}

/** For the create-owner CLI. Throws OwnerExistsError when an owner is already there. */
export async function createOwner(
  db: Db,
  input: { login: string, firstName: string, lastName: string },
  publicUrl: string,
): Promise<CreateUserResponse> {
  if (await findOwner(db)) throw new OwnerExistsError()
  return createUserWithInvite(db, { ...input, role: 'owner', isAdmin: true }, { createdBy: null, publicUrl })
}

/** For `create-owner --reset`: a fresh invite for the existing owner (same semantics as the admin reset). */
export async function resetOwner(db: Db, publicUrl: string): Promise<{ owner: UserDto, link: InviteLinkResponse } | undefined> {
  const owner = await findOwner(db)
  if (!owner) return undefined
  const link = await resetAccessAndInvite(db, owner.id, { createdBy: null, publicUrl })
  return link && { owner: await loadUserDto(db, owner), link }
}

/** An unused, unexpired invite of an active user who has not finished onboarding (the link of «Новый пароль» is not one: password-link.ts). */
export async function findOpenInvite(db: Executor, token: string, now: Date): Promise<{ invite: Invite, user: User } | undefined> {
  const [row] = await db
    .select({ invite: invites, user: users })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(and(
      eq(invites.tokenHash, hashToken(token)),
      eq(invites.kind, 'invite'),
      isNull(invites.usedAt),
      gt(invites.expiresAt, now),
      isNull(users.disabledAt),
      eq(users.totpEnabled, false),
    ))
    .limit(1)
  return row
}

/**
 * Admin rows locked FOR UPDATE in id order. Taking this lock before touching a target user
 * serialises concurrent demote/disable requests, so two admins cannot remove each other at once.
 */
export async function lockActiveAdmins(tx: Tx): Promise<{ id: string }[]> {
  return tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isAdmin, true), isNull(users.disabledAt)))
    .orderBy(asc(users.id))
    .for('update')
}

/**
 * The row of an active user, locked FOR SHARE until the transaction ends; undefined when there is no such user or they are
 * blocked. Whatever hands out a way in — an authorization code, an AI token, a Telegram code or link, a push subscription — takes
 * this first, in its own transaction and before it writes anything. Blocking holds every user row FOR UPDATE and then cuts the
 * entrances (closeAllEntrances): an issue that came before waits it out and is cut with the rest, one that comes after sees the
 * block and refuses — so nothing is left that the unblock would bring back to life. The order is also what spares the two a
 * deadlock (40P01): an issue that had written its code or token row and only then waited for the user row would hold the very row
 * the cut is waiting to delete. The sign-in (a session) does not take the share: it begins with an UPDATE of the row, because two
 * sign-ins of one person would each hold the share and wait for the other's update (POST /auth/verify, routes.ts).
 */
export async function lockActiveUser(tx: Tx, userId: string): Promise<User | undefined> {
  if (!isUuid(userId)) return undefined
  const [row] = await tx
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.disabledAt)))
    .for('share')
  return row
}

// ---------- sessions & login attempts ----------

export interface ClientMeta {
  userAgent?: string | null
  ip?: string | null
}

/** New web sign-ins always issue a short access credential and a rotating refresh credential. */
// The caller holds this user's row FOR UPDATE in this transaction, before any session/revocation rows are written.
export async function createSession(db: Tx, userId: string, meta: ClientMeta, webKey: Buffer, now: Date = new Date()): Promise<WebSessionCredentials> {
  const [family] = await db.insert(sessions).values({
    userId,
    // Legacy token_hash stays non-null/unique, but this random value is never issued as a credential.
    // In an upgraded legacy family it retains the original cookie hash for the bounded bootstrap retry.
    tokenHash: hashToken(generateToken()),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: sessionExpiresAt(now),
    refreshStartedAt: now,
    userAgent: meta.userAgent ? meta.userAgent.slice(0, 512) : null,
    ip: meta.ip ?? null,
  }).returning()
  return issueWebGeneration(db, family!, 0, webKey, now)
}

export async function loginThrottle(db: Executor, login: string, ip: string | null, now: number): Promise<ThrottleDecision> {
  const since = new Date(now - throttleLookbackMs())
  const failures = async (subject: SQL) => {
    const rows = await db
      .select({ at: loginAttempts.at })
      .from(loginAttempts)
      .where(and(subject, eq(loginAttempts.success, false), gt(loginAttempts.at, since)))
    return rows.map((row) => row.at.getTime())
  }
  const [loginFailures, ipFailures] = await Promise.all([
    failures(eq(loginAttempts.login, login)),
    ip ? failures(eq(loginAttempts.ip, ip)) : Promise.resolve([]),
  ])
  return checkLoginThrottle({ loginFailures, ipFailures, now })
}

export async function recordLoginAttempt(db: Executor, login: string, ip: string | null, success: boolean, now: number): Promise<void> {
  await db.insert(loginAttempts).values({ login, ip, success, at: new Date(now) })
}

/**
 * Checks a TOTP code (rejecting replays via totp_last_step) or consumes a recovery code.
 * Both writes are conditional, so two parallel requests cannot use the same code.
 */
export async function verifySecondFactor(
  db: Executor,
  user: User,
  secret: string | null,
  input: { code?: string, recoveryCode?: string },
  now: number,
): Promise<boolean> {
  if (input.code) {
    if (!secret) return false
    const step = verifyTotp(secret, input.code, now, { lastUsedStep: user.totpLastStep })
    if (step === null) return false
    const updated = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id })
    return updated.length === 1
  }
  if (input.recoveryCode) {
    const rows = await db
      .select({ codeHash: recoveryCodes.codeHash })
      .from(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, user.id), isNull(recoveryCodes.usedAt)))
    const match = findMatchingRecoveryCode(input.recoveryCode, rows.map((row) => row.codeHash))
    if (!match) return false
    const deleted = await db
      .delete(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, user.id), eq(recoveryCodes.codeHash, match)))
      .returning({ id: recoveryCodes.id })
    return deleted.length > 0
  }
  return false
}
