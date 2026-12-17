import type { ConfirmPasswordRecoveryInput, PasswordRecoveryInfo, PasswordRecoveryRequested } from '@task-manager/shared/model'
import { and, count, desc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import { decryptSecret, generateToken, hashPassword, hashToken, PASSWORD_PROBLEM_MESSAGES, validatePasswordPolicy } from '../../auth'
import type { Db } from '../../db/client'
import { passwordRecoveryRequests as requests, recoveryEmails, users, type User } from '../../db/schema'
import { apiError, type ApiHttpError } from '../../http/errors'
import { emailAuthFingerprint } from '../email/service'
import type { EmailTransport } from '../email/transport'
import { lockStructure } from '../org/locks'
import { finishPasswordChange } from './password-finalizer'
import { PasswordRecoveryQueue } from './password-recovery-queue'
import { hasSignIn } from './password-link'
import { loginThrottle, recordLoginAttempt, verifySecondFactor, type ClientMeta, type Tx } from './service'

export const PASSWORD_RECOVERY_TTL_MS = 30 * 60_000
export const PASSWORD_RECOVERY_RESEND_MS = 60_000
export const PASSWORD_RECOVERY_WINDOW_MS = 60 * 60_000
export const PASSWORD_RECOVERY_EMAIL_LIMIT = 5
export const PASSWORD_RECOVERY_IP_LIMIT = 20
export const PASSWORD_RECOVERY_MAX_FAILURES = 5
// Public reservation takes only this lock. Worker issue/activation take it LAST, after structure/user/proof;
// never take an account/structure lock while holding it. It serializes the latest-reservation check through commit.
export const PASSWORD_RECOVERY_RESERVATION_LOCK = 2026111141

const gone = () => apiError(410, 'invite_invalid', { message: 'Ссылка восстановления недействительна или устарела' })
const unavailable = () => apiError(503, 'unavailable', { message: 'Восстановление по почте сейчас недоступно' })
const throttled = (retryAfterMs: number) => apiError(429, 'throttled', { message: 'Слишком много попыток, попробуйте позже', retryAfterMs })
type Outcome<T> = { value: T } | { error: ApiHttpError }
function unwrap<T>(outcome: Outcome<T>): T {
  if ('error' in outcome) throw outcome.error
  return outcome.value
}
function passwordPolicy(password: string, user: Pick<User, 'login'>): void {
  const problems = validatePasswordPolicy(password, { login: user.login })
  if (problems.length) throw apiError(400, 'weak_password', {
    message: problems.map((problem) => PASSWORD_PROBLEM_MESSAGES[problem]).join('. '), details: problems,
  })
}
export function buildPasswordRecoveryUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/recover-password#token=${encodeURIComponent(token)}`
}

/** No public account lookup and no SMTP await in request(). Only the bounded worker knows whether a contact exists. */
export class PasswordRecoveryService {
  constructor(
    private readonly db: Db,
    private readonly transport: EmailTransport | null,
    private readonly publicUrl: string,
    private readonly key: Buffer | null,
    private readonly webKey: Buffer | null,
    readonly queue = new PasswordRecoveryQueue(),
    private readonly hashNewPassword: typeof hashPassword = hashPassword,
  ) {}

  async request(email: string, ip: string | null): Promise<PasswordRecoveryRequested> {
    if (!this.transport || !this.key || !this.webKey) throw unavailable()
    const slot = this.queue.reserve()
    if (!slot) throw unavailable()
    try {
      const emailHash = hashToken(email)
      const ipHash = ip ? hashToken(ip) : null
      const id = await this.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${PASSWORD_RECOVERY_RESERVATION_LOCK})`)
        const now = new Date()
        const since = new Date(now.getTime() - PASSWORD_RECOVERY_WINDOW_MS)
        const [last] = await tx.select({ at: requests.createdAt }).from(requests)
          .where(eq(requests.emailHash, emailHash)).orderBy(desc(requests.id)).limit(1)
        if (last && now.getTime() - last.at.getTime() < PASSWORD_RECOVERY_RESEND_MS) {
          throw throttled(PASSWORD_RECOVERY_RESEND_MS - (now.getTime() - last.at.getTime()))
        }
        for (const [subject, limit] of [
          [eq(requests.emailHash, emailHash), PASSWORD_RECOVERY_EMAIL_LIMIT],
          ...(ipHash ? [[eq(requests.ipHash, ipHash), PASSWORD_RECOVERY_IP_LIMIT] as const] : []),
        ] as const) {
          const [total] = await tx.select({ n: count() }).from(requests).where(and(subject, gt(requests.createdAt, since)))
          if (total!.n >= limit) throw throttled(PASSWORD_RECOVERY_WINDOW_MS)
        }
        const [row] = await tx.insert(requests).values({ emailHash, ipHash, createdAt: now }).returning({ id: requests.id })
        return row!.id
      })
      if (!slot.start((signal) => this.send(id, email, signal))) throw unavailable()
      return { accepted: true }
    } finally { slot.release() }
  }

  /** Any newer committed reservation blocks an older job's first issue/activation, even if that newer job later fails.
   * Already-active proofs are not checked here by inspect/confirm: they remain usable until an actual replacement issue.
   * Caller already holds structure/user/proof locks; public reservation never takes those locks, so there is no reverse edge.
   */
  private async isLatestReservation(tx: Tx, id: number, emailHash: string): Promise<boolean> {
    await tx.execute(sql`select pg_advisory_xact_lock(${PASSWORD_RECOVERY_RESERVATION_LOCK})`)
    const [newer] = await tx.select({ id: requests.id }).from(requests).where(and(
      eq(requests.emailHash, emailHash), gt(requests.id, id),
    )).limit(1)
    return !newer
  }

  private async send(id: number, email: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    let issued = false
    try {
      // Find only the private verified contact; ordinary users.email is deliberately never queried.
      const [contact] = await this.db.select().from(recoveryEmails).where(eq(recoveryEmails.email, email))
      if (!contact || signal.aborted) return
      const token = generateToken()
      const reserved = await this.db.transaction(async (tx) => {
        await lockStructure(tx, 'read')
        const [user] = await tx.select().from(users).where(eq(users.id, contact.userId)).for('update')
        const [proof] = await tx.select().from(requests).where(eq(requests.id, id)).for('update')
        const [current] = await tx.select().from(recoveryEmails).where(eq(recoveryEmails.userId, contact.userId))
        if (!proof) return false
        if (!await this.isLatestReservation(tx, id, proof.emailHash)) {
          await tx.update(requests).set({ invalidatedAt: new Date() }).where(eq(requests.id, id))
          return false
        }
        const now = new Date()
        if (signal.aborted || !user || user.disabledAt || !hasSignIn(user) || !user.totpSecretEnc ||
          proof.invalidatedAt || proof.tokenHash || !current || current.email !== email ||
          current.verifiedAt.getTime() > proof.createdAt.getTime()) return false
        // Replace only older jobs/proofs. A newer public reservation will make its own issue decision when processed.
        await tx.update(requests).set({ invalidatedAt: now }).where(and(
          or(eq(requests.userId, user.id), eq(requests.emailHash, proof.emailHash)), lt(requests.id, id),
          isNull(requests.usedAt), isNull(requests.invalidatedAt),
        ))
        await tx.update(requests).set({
          userId: user.id, tokenHash: hashToken(token), authFingerprint: emailAuthFingerprint(user), verifiedAt: current.verifiedAt,
          issuedAt: now, expiresAt: new Date(now.getTime() + PASSWORD_RECOVERY_TTL_MS), invalidatedAt: null,
        }).where(eq(requests.id, id))
        return true
      })
      if (!reserved) return
      issued = true
      if (signal.aborted) return
      // No organization/account/proof lock spans network IO. Exceptions are intentionally not logged.
      await this.transport!.send({
        to: email, subject: 'Восстановление пароля',
        text: `Задайте новый пароль в течение 30 минут:\n${buildPasswordRecoveryUrl(this.publicUrl, token)}\nПотребуется текущий код из приложения или резервный код. Если вы не запрашивали восстановление, проигнорируйте письмо.`,
      })
      const activated = await this.db.transaction(async (tx) => {
        await lockStructure(tx, 'read')
        const [user] = await tx.select().from(users).where(eq(users.id, contact.userId)).for('update')
        const [proof] = await tx.select().from(requests).where(eq(requests.id, id)).for('update')
        const [current] = await tx.select().from(recoveryEmails).where(eq(recoveryEmails.userId, contact.userId))
        if (!proof || !await this.isLatestReservation(tx, id, proof.emailHash)) return false
        const now = new Date()
        if (signal.aborted || !this.matches(user, proof, current, now, false)) return false
        await tx.update(requests).set({ sentAt: now }).where(eq(requests.id, id))
        return true
      })
      if (activated) issued = false // Transfer ownership only after the activation transaction committed.
    } finally {
      if (issued || signal.aborted) await this.db.update(requests).set({ invalidatedAt: new Date() })
        .where(and(eq(requests.id, id), isNull(requests.usedAt), isNull(requests.invalidatedAt)))
    }
  }

  private matches(
    user: User | undefined,
    proof: typeof requests.$inferSelect | undefined,
    contact: typeof recoveryEmails.$inferSelect | undefined,
    now: Date,
    requireSent = true,
  ): boolean {
    return Boolean(user && !user.disabledAt && hasSignIn(user) && user.totpSecretEnc && proof &&
      !proof.usedAt && !proof.invalidatedAt && proof.tokenHash && proof.userId === user.id &&
      (!requireSent || proof.sentAt) && proof.expiresAt && proof.expiresAt > now && proof.failures < PASSWORD_RECOVERY_MAX_FAILURES &&
      proof.authFingerprint === emailAuthFingerprint(user) && contact && hashToken(contact.email) === proof.emailHash &&
      proof.verifiedAt?.getTime() === contact.verifiedAt.getTime())
  }

  private async find(token: string) {
    const [row] = await this.db.select({ proof: requests, user: users, contact: recoveryEmails }).from(requests)
      .innerJoin(users, eq(users.id, requests.userId))
      .innerJoin(recoveryEmails, eq(recoveryEmails.userId, users.id))
      .where(and(eq(requests.tokenHash, hashToken(token)), isNotNull(requests.sentAt), isNull(requests.usedAt),
        isNull(requests.invalidatedAt), gt(requests.expiresAt, new Date()), lt(requests.failures, PASSWORD_RECOVERY_MAX_FAILURES))).limit(1)
    if (!row || !this.matches(row.user, row.proof, row.contact, new Date())) throw gone()
    return row
  }

  async inspect(token: string): Promise<PasswordRecoveryInfo> {
    const { user, proof } = await this.find(token)
    return { login: user.login, expiresAt: proof.expiresAt!.toISOString() }
  }

  async confirm(input: ConfirmPasswordRecoveryInput, meta: ClientMeta, offerWelcome: boolean) {
    if (!this.key || !this.webKey) throw unavailable()
    const ip = meta.ip ?? null
    const found = await this.find(input.token)
    // Reject an existing login/IP lock before spending Argon2 CPU. This is only an early rejection;
    // the transaction below still rechecks the fresh throttle/proof/factor state after all account/proof waits.
    const preliminary = await loginThrottle(this.db, found.user.login, ip, Date.now())
    if (!preliminary.allowed) throw throttled(preliminary.retryAfterMs)
    passwordPolicy(input.password, found.user)
    // Hashing may be slow. All ownership, credentials, expiry and factor checks below use the fresh locked state.
    const passwordHash = await this.hashNewPassword(input.password)
    return unwrap(await this.db.transaction(async (tx): Promise<Outcome<Awaited<ReturnType<typeof finishPasswordChange>>>> => {
      await lockStructure(tx, 'read')
      const [user] = await tx.select().from(users).where(eq(users.id, found.user.id)).for('update')
      const [proof] = await tx.select().from(requests).where(eq(requests.id, found.proof.id)).for('update')
      const [contact] = await tx.select().from(recoveryEmails).where(eq(recoveryEmails.userId, found.user.id))
      if (!this.matches(user, proof, contact, new Date())) return { error: gone() }
      const decision = await loginThrottle(tx, user!.login, ip, Date.now())
      const now = new Date()
      if (!this.matches(user, proof, contact, now)) return { error: gone() }
      if (!decision.allowed) return { error: throttled(decision.retryAfterMs) }
      passwordPolicy(input.password, user!)
      const ok = await verifySecondFactor(tx, user!, decryptSecret(user!.totpSecretEnc!, this.key!), input, now.getTime())
      if (!ok) {
        const failures = proof!.failures + 1
        await tx.update(requests).set({ failures, ...(failures === PASSWORD_RECOVERY_MAX_FAILURES ? { invalidatedAt: now } : {}) })
          .where(eq(requests.id, proof!.id))
        await recordLoginAttempt(tx, user!.login, ip, false, now.getTime())
        return { error: failures === PASSWORD_RECOVERY_MAX_FAILURES ? gone() : apiError(400, 'invalid_code', { message: 'Неверный код' }) }
      }
      await tx.update(requests).set({ usedAt: now }).where(eq(requests.id, proof!.id))
      return { value: await this.finish(tx, user!, { passwordHash, now, meta, offerWelcome: offerWelcome && user!.lastLoginAt === null }) }
    }))
  }

  private finish(tx: Tx, user: User, args: { passwordHash: string; now: Date; meta: ClientMeta; offerWelcome: boolean }) {
    return finishPasswordChange(tx, user, { ...args, webKey: this.webKey!, basis: 'по подтверждённой почте' })
  }
}
