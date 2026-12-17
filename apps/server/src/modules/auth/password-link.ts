import type { InviteLinkResponse } from '@task-manager/shared/model'
import { and, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { generateToken, hashToken, inviteExpiresAt } from '../../auth'
import type { Db } from '../../db/client'
import { invites, users, type Invite, type User } from '../../db/schema'
import { apiError } from '../../http/errors'
import { verifySecondFactor, type ClientMeta, type Tx } from './service'
import { finishPasswordChange } from './password-finalizer'
import { invalidatePasswordRecovery } from './password-recovery-proofs'
import type { WebSessionCredentials } from './web-refresh'

// «Новый пароль»: a one-time link, 72 hours like an invitation, by which a person who has forgotten the
// password sets a new one and proves it is them with the current code from the app (or a recovery code). The code from the app,
// the recovery codes, Telegram and the AI assistants stay; every sign-in on a device is closed. The link is a row of `invites`
// with kind 'password'.

type Executor = Db | Tx

/** The wrong codes a link takes: the fifth burns it (a 6-digit code is guessable, and the link replaces the password). */
export const PASSWORD_LINK_MAX_FAILURES = 5

export function buildPasswordUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/password/${token}`
}

/** The account has a password and a code from the app (registration finished, not reset since): the one a link for a new password is for. */
export function hasSignIn(user: Pick<User, 'passwordHash' | 'totpEnabled'>): boolean {
  return user.passwordHash !== null && user.totpEnabled
}

/** 409 text for an account the link is not for: registration is not finished (or was reset), so the person needs the invitation. */
export const NO_SIGN_IN_MESSAGE = 'Сотрудник ещё не закончил регистрацию — нужна новая ссылка-приглашение'

/** A link for a new password. The unused links of the person are dropped: only the newest works. The caller has checked who may. */
export async function createPasswordLink(
  tx: Executor,
  userId: string,
  options: { createdBy: string | null; publicUrl: string; now?: Date },
): Promise<InviteLinkResponse> {
  await invalidatePasswordRecovery(tx, userId)
  await tx.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt)))
  const token = generateToken()
  const expiresAt = inviteExpiresAt(options.now)
  await tx.insert(invites).values({ userId, kind: 'password', tokenHash: hashToken(token), expiresAt, createdBy: options.createdBy })
  return { inviteUrl: buildPasswordUrl(options.publicUrl, token), expiresAt: expiresAt.toISOString() }
}

/**
 * The same link from the server console (`npm run password:link`), for any login — the owner's too: nobody gives the owner a link
 * from the card, and `create-owner --reset` takes everything away. Undefined when there is no such login; 409 for a blocked
 * account and for one without a password and a code from the app.
 */
export async function createPasswordLinkForLogin(
  db: Db,
  login: string,
  publicUrl: string,
): Promise<{ user: User; link: InviteLinkResponse } | undefined> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.login, login.trim().toLowerCase())).for('update')
    if (!user) return undefined
    if (user.disabledAt) throw apiError(409, 'conflict', { message: 'Пользователь отключён' })
    if (!hasSignIn(user)) throw apiError(409, 'conflict', { message: NO_SIGN_IN_MESSAGE })
    return { user, link: await createPasswordLink(tx, user.id, { createdBy: null, publicUrl }) }
  })
}

/** An unused, unexpired, unburned link of an active user who has a password and a code from the app. */
export async function findOpenPasswordLink(db: Executor, token: string, now: Date): Promise<{ link: Invite; user: User } | undefined> {
  const [row] = await db
    .select({ link: invites, user: users })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(
      and(
        eq(invites.tokenHash, hashToken(token)),
        eq(invites.kind, 'password'),
        isNull(invites.usedAt),
        gt(invites.expiresAt, now),
        lt(invites.failures, PASSWORD_LINK_MAX_FAILURES),
        isNull(users.disabledAt),
        eq(users.totpEnabled, true),
        isNotNull(users.passwordHash),
      ),
    )
    .limit(1)
  return row
}

export interface PasswordChangeArgs {
  linkId: string
  userId: string
  /** The code from the app is checked against this secret: it is read again under the lock, and the change is refused if it was reset meanwhile. */
  secretEnc: string
  secret: string
  /** The new password, already hashed (argon2 takes its time, and not while the person's row is locked). */
  passwordHash: string
  webKey: Buffer
  code?: string
  recoveryCode?: string
  meta: ClientMeta
  now: Date
  /** The very first entry with the tours on: the welcome is due (as at the sign-in with a code). */
  offerWelcome: boolean
}

export type PasswordChange =
  | { kind: 'changed'; user: User; sessionToken: WebSessionCredentials; removedSessionIds: string[] }
  /** The code did not fit; `burned` when that was the fifth. */
  | { kind: 'wrong_code'; burned: boolean }
  /** The link is used up, burned, replaced, expired or the account changed under it («Сбросить вход», «Отключить»). */
  | { kind: 'gone' }

/**
 * The whole change in one transaction. The person's row is taken first, as every admin action takes it (lockAllUsers), so
 * «Сбросить вход», «Отключить» and a new link either wait for this or have been done already — and then the link is gone. Under the
 * lock the attempts at one link are one at a time, so the five wrong codes are counted exactly, however many requests come together.
 * A wrong code counts against the link and nothing else changes; the right one — with the new password, the closing of every
 * other sign-in and the new session of this device — is written all together, the spent code with it.
 */
export async function changePasswordByLink(db: Db, args: PasswordChangeArgs): Promise<PasswordChange> {
  return db.transaction(async (tx): Promise<PasswordChange> => {
    const [user] = await tx.select().from(users).where(eq(users.id, args.userId)).for('update')
    const [link] = await tx
      .select()
      .from(invites)
      .where(
        and(
          eq(invites.id, args.linkId),
          eq(invites.kind, 'password'),
          isNull(invites.usedAt),
          gt(invites.expiresAt, args.now),
          lt(invites.failures, PASSWORD_LINK_MAX_FAILURES),
        ),
      )
      .for('update')
    if (!user || !link || user.disabledAt || !hasSignIn(user) || user.totpSecretEnc !== args.secretEnc) return { kind: 'gone' }

    const ok = await verifySecondFactor(tx, user, args.secret, { code: args.code, recoveryCode: args.recoveryCode }, args.now.getTime())
    if (!ok) {
      const [counted] = await tx
        .update(invites)
        .set({ failures: sql`${invites.failures} + 1` })
        .where(eq(invites.id, link.id))
        .returning({ failures: invites.failures })
      return { kind: 'wrong_code', burned: counted!.failures >= PASSWORD_LINK_MAX_FAILURES }
    }

    await tx.update(invites).set({ usedAt: args.now }).where(eq(invites.id, link.id))
    return { kind: 'changed', ...await finishPasswordChange(tx, user, { ...args, basis: 'по ссылке' }) }
  })
}
