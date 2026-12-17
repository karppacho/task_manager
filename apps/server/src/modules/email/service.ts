import type { RecoveryEmailRequested, RecoveryEmailStatus, RequestRecoveryEmailInput, RemoveRecoveryEmailInput } from '@task-manager/shared/model'
import { and, count, desc, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { decryptSecret, generateToken, hashToken } from '../../auth'
import type { Db } from '../../db/client'
import { emailVerifications, recoveryEmails, users, type User } from '../../db/schema'
import { apiError, type ApiHttpError } from '../../http/errors'
import type { RequestActor } from '../../http/session'
import { loginThrottle, recordLoginAttempt, verifySecondFactor, type Tx } from '../auth/service'
import { hasCurrentWebAccess } from '../auth/web-refresh'
import { invalidatePasswordRecovery } from '../auth/password-recovery-proofs'
import { lockStructure } from '../org/locks'
import type { EmailTransport } from './transport'

export const EMAIL_VERIFICATION_TTL_MS = 30 * 60_000
export const EMAIL_RESEND_MS = 60_000
export const EMAIL_SEND_WINDOW_MS = 60 * 60_000
export const EMAIL_USER_SEND_LIMIT = 6
export const EMAIL_TARGET_SEND_LIMIT = 5
export const EMAIL_IP_SEND_LIMIT = 20
export const EMAIL_CONFIRM_MAX_FAILURES = 5
// Taken after structure/user. Serializes only short send reservations, so per-address/IP limits hold across accounts.
const EMAIL_SEND_LOCK = 2026111040

interface Context {
  actor: Pick<RequestActor, 'id' | 'sessionId' | 'webTokenId'>
  ip: string | null
  now?: Date
}
type Outcome<T> = { value: T } | { error: ApiHttpError }
const gone = () => apiError(410, 'invite_invalid', { message: 'Ссылка подтверждения почты недействительна или устарела' })
const throttled = (retryAfterMs: number) => apiError(429, 'throttled', { message: 'Слишком много попыток, попробуйте позже', retryAfterMs })

/** Credential replacement invalidates pending proofs; contact/profile edits and role changes do not establish ownership. */
export function emailAuthFingerprint(user: Pick<User, 'passwordHash' | 'totpSecretEnc'>): string {
  return hashToken(JSON.stringify([user.passwordHash, user.totpSecretEnc]))
}

export function buildEmailVerificationUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/confirm-email#token=${encodeURIComponent(token)}`
}

/** Rechecks the actual account and session AFTER waiting for the user lock, never trusting stale request roles or rights. */
async function lockSelf(tx: Tx, context: Context, serializeClaims = false): Promise<User> {
  await lockStructure(tx, 'read')
  const [user] = await tx.select().from(users).where(eq(users.id, context.actor.id)).for('update')
  if (serializeClaims) await tx.execute(sql`select pg_advisory_xact_lock(${EMAIL_SEND_LOCK})`)
  const now = new Date() // A request may have waited behind account/session revocation.
  if (!user || user.disabledAt || !await hasCurrentWebAccess(tx, context.actor, now)) throw apiError(401, 'unauthorized')
  if (!user.totpEnabled || !user.totpSecretEnc || !user.passwordHash) {
    throw apiError(403, 'forbidden', { message: 'Сначала настройте вход с двухфакторной проверкой' })
  }
  return user
}

async function attemptLimit(tx: Tx, user: User, context: Context, now: Date): Promise<ApiHttpError | null> {
  const decision = await loginThrottle(tx, user.login, context.ip, now.getTime())
  return decision.allowed ? null : throttled(decision.retryAfterMs)
}

async function secondFactor(tx: Tx, user: User, context: Context, input: RemoveRecoveryEmailInput, key: Buffer, now: Date): Promise<ApiHttpError | null> {
  const limited = await attemptLimit(tx, user, context, now)
  if (limited) return limited
  const ok = await verifySecondFactor(tx, user, decryptSecret(user.totpSecretEnc!, key), input, now.getTime())
  if (ok) return null
  await recordLoginAttempt(tx, user.login, context.ip, false, now.getTime())
  return apiError(400, 'invalid_code', { message: 'Неверный код' })
}

function unwrap<T>(outcome: Outcome<T>): T {
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

async function invalidatePending(tx: Tx, userId: string, now: Date): Promise<void> {
  await tx.update(emailVerifications).set({ invalidatedAt: now }).where(and(
    eq(emailVerifications.userId, userId), isNull(emailVerifications.usedAt), isNull(emailVerifications.invalidatedAt),
  ))
}

export class RecoveryEmailService {
  constructor(private readonly db: Db, private readonly transport: EmailTransport | null, private readonly publicUrl: string, private readonly key: Buffer | null) {}

  async status(context: Context): Promise<RecoveryEmailStatus> {
    return this.db.transaction(async (tx) => {
      const user = await lockSelf(tx, context)
      const now = context.now ?? new Date()
      const [verified] = await tx.select().from(recoveryEmails).where(eq(recoveryEmails.userId, user.id))
      const [pending] = await tx.select().from(emailVerifications).where(and(
        eq(emailVerifications.userId, user.id), eq(emailVerifications.authFingerprint, emailAuthFingerprint(user)),
        isNotNull(emailVerifications.sentAt), isNull(emailVerifications.usedAt), isNull(emailVerifications.invalidatedAt),
        gt(emailVerifications.expiresAt, now), lt(emailVerifications.failures, EMAIL_CONFIRM_MAX_FAILURES),
      )).orderBy(desc(emailVerifications.createdAt)).limit(1)
      return {
        configured: this.transport !== null && this.key !== null,
        verifiedEmail: verified?.email ?? null, verifiedAt: verified?.verifiedAt.toISOString() ?? null,
        pendingEmail: pending?.email ?? null, expiresAt: pending?.expiresAt.toISOString() ?? null,
      }
    })
  }

  async request(context: Context, input: RequestRecoveryEmailInput): Promise<RecoveryEmailRequested> {
    if (!this.transport || !this.key) throw apiError(503, 'unavailable', {
      message: 'Отправка почты не настроена', details: { reason: 'email_not_configured' },
    })
    const token = generateToken()
    const ipHash = context.ip ? hashToken(context.ip) : null
    const reserved = unwrap(await this.db.transaction(async (tx): Promise<Outcome<{ id: string; fingerprint: string; expiresAt: Date }>> => {
      const user = await lockSelf(tx, context, true)
      const now = context.now ?? new Date()
      const expiresAt = new Date(now.getTime() + EMAIL_VERIFICATION_TTL_MS)
      const since = new Date(now.getTime() - EMAIL_SEND_WINDOW_MS)
      const [last] = await tx.select({ at: emailVerifications.createdAt }).from(emailVerifications)
        .where(eq(emailVerifications.userId, user.id)).orderBy(desc(emailVerifications.createdAt)).limit(1)
      if (last && now.getTime() - last.at.getTime() < EMAIL_RESEND_MS) return { error: throttled(EMAIL_RESEND_MS - (now.getTime() - last.at.getTime())) }
      for (const [subject, limit] of [
        [eq(emailVerifications.userId, user.id), EMAIL_USER_SEND_LIMIT],
        [eq(emailVerifications.email, input.email), EMAIL_TARGET_SEND_LIMIT],
        ...(ipHash ? [[eq(emailVerifications.ipHash, ipHash), EMAIL_IP_SEND_LIMIT] as const] : []),
      ] as const) {
        const [total] = await tx.select({ n: count() }).from(emailVerifications).where(and(subject, gt(emailVerifications.createdAt, since)))
        if (total!.n >= limit) return { error: throttled(EMAIL_SEND_WINDOW_MS) }
      }
      const invalidFactor = await secondFactor(tx, user, context, input, this.key!, now)
      if (invalidFactor) return { error: invalidFactor }
      await invalidatePending(tx, user.id, now)
      const fingerprint = emailAuthFingerprint(user)
      const [row] = await tx.insert(emailVerifications).values({
        userId: user.id, email: input.email, tokenHash: hashToken(token), authFingerprint: fingerprint,
        ipHash, createdAt: now, expiresAt,
      }).returning({ id: emailVerifications.id })
      return { value: { id: row!.id, fingerprint, expiresAt } }
    }))
    // Network is deliberately outside every DB/organization lock. A failed/uncertain send never activates the token.
    try {
      await this.transport.send({
        to: input.email, subject: 'Подтвердите почту для восстановления доступа',
        text: `Подтвердите почту в течение 30 минут:\n${buildEmailVerificationUrl(this.publicUrl, token)}\nЕсли вы не запрашивали подтверждение, проигнорируйте письмо.`,
      })
    } catch {
      await this.db.update(emailVerifications).set({ invalidatedAt: new Date() }).where(eq(emailVerifications.id, reserved.id))
      throw apiError(503, 'unavailable', { message: 'Почтовый сервер не подтвердил отправку. Повторите позже', details: { reason: 'email_send_failed' } })
    }
    await this.db.transaction(async (tx) => {
      const user = await lockSelf(tx, context)
      if (emailAuthFingerprint(user) !== reserved.fingerprint) throw gone()
      const [sent] = await tx.update(emailVerifications).set({ sentAt: new Date() }).where(and(
        eq(emailVerifications.id, reserved.id), isNull(emailVerifications.invalidatedAt),
        isNull(emailVerifications.usedAt), gt(emailVerifications.expiresAt, new Date()),
      )).returning({ id: emailVerifications.id })
      if (!sent) throw gone()
    })
    return { accepted: true, expiresAt: reserved.expiresAt.toISOString() }
  }

  async confirm(context: Context, token: string): Promise<void> {
    unwrap(await this.db.transaction(async (tx): Promise<Outcome<void>> => {
      const user = await lockSelf(tx, context, true)
      const now = context.now ?? new Date()
      const limited = await attemptLimit(tx, user, context, now)
      if (limited) return { error: limited }
      const [pending] = await tx.select().from(emailVerifications).where(and(
        eq(emailVerifications.userId, user.id), eq(emailVerifications.authFingerprint, emailAuthFingerprint(user)),
        isNotNull(emailVerifications.sentAt), isNull(emailVerifications.usedAt), isNull(emailVerifications.invalidatedAt),
        gt(emailVerifications.expiresAt, now), lt(emailVerifications.failures, EMAIL_CONFIRM_MAX_FAILURES),
      )).orderBy(desc(emailVerifications.createdAt)).limit(1).for('update')
      if (!pending) return { error: gone() }
      if (pending.tokenHash !== hashToken(token)) {
        const failures = pending.failures + 1
        await tx.update(emailVerifications).set({ failures, ...(failures >= EMAIL_CONFIRM_MAX_FAILURES ? { invalidatedAt: now } : {}) })
          .where(eq(emailVerifications.id, pending.id))
        await recordLoginAttempt(tx, user.login, context.ip, false, now.getTime())
        return { error: gone() }
      }
      // The cross-account claim lock makes replacement atomic while preserving the old verified contact on conflict.
      const [holder] = await tx.select({ userId: recoveryEmails.userId }).from(recoveryEmails).where(eq(recoveryEmails.email, pending.email))
      if (holder && holder.userId !== user.id) return { error: apiError(409, 'conflict', { message: 'Этот адрес уже используется для восстановления доступа' }) }
      await invalidatePasswordRecovery(tx, user.id, now, pending.email)
      await tx.insert(recoveryEmails).values({ userId: user.id, email: pending.email, verifiedAt: now })
        .onConflictDoUpdate({ target: recoveryEmails.userId, set: { email: pending.email, verifiedAt: now } })
      await tx.update(emailVerifications).set({ usedAt: now }).where(eq(emailVerifications.id, pending.id))
      return { value: undefined }
    }))
  }

  async remove(context: Context, input: RemoveRecoveryEmailInput): Promise<void> {
    if (!this.key) throw apiError(503, 'unavailable', { details: { reason: 'email_not_configured' } })
    unwrap(await this.db.transaction(async (tx): Promise<Outcome<void>> => {
      const user = await lockSelf(tx, context)
      const now = context.now ?? new Date()
      const invalidFactor = await secondFactor(tx, user, context, input, this.key!, now)
      if (invalidFactor) return { error: invalidFactor }
      await invalidatePasswordRecovery(tx, user.id, now)
      await tx.delete(recoveryEmails).where(eq(recoveryEmails.userId, user.id))
      await invalidatePending(tx, user.id, now)
      return { value: undefined }
    }))
  }
}
