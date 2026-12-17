import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { decryptSecret, hashPassword, PASSWORD_PROBLEM_MESSAGES, validatePasswordPolicy, verifyPassword } from '../../auth'
import type { Db } from '../../db/client'
import { users } from '../../db/schema'
import { ApiHttpError, apiError } from '../../http/errors'
import type { RequestActor } from '../../http/session'
import { record } from '../admin/journal'
import { lockStructure } from '../org/locks'
import { invalidatePasswordRecovery } from './password-recovery-proofs'
import { loginThrottle, recordLoginAttempt, verifySecondFactor, type Tx } from './service'
import { hasCurrentWebAccess } from './web-refresh'
import { closeWebSessions } from './web-sessions'

export const OwnPasswordInput = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().max(4096),
  code: z.string().trim().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().trim().min(1).max(64).optional(),
}).strict().refine(input => !(input.code !== undefined && input.recoveryCode !== undefined))
export type OwnPasswordInput = z.infer<typeof OwnPasswordInput>
export interface OwnPasswordStatus { passwordSet: boolean; totpEnabled: boolean }
const unavailable = () => apiError(503, 'unavailable', { message: 'Проверка личности временно недоступна. Обратитесь к администратору.' })
const throttled = (retryAfterMs: number) => apiError(429, 'throttled', { retryAfterMs })

/** A web-only operation. The user lock is shared with login/refresh, reset and session revocation. */
export class OwnPasswordService {
  constructor(private readonly db: Db, private readonly key: Buffer | null) {}

  private async account(tx: Tx, actor: RequestActor) {
    await lockStructure(tx, 'read')
    const [user] = await tx.select().from(users).where(eq(users.id, actor.id)).for('update')
    if (!user || user.disabledAt || !await hasCurrentWebAccess(tx, actor)) throw apiError(401, 'unauthorized')
    return user
  }

  async status(actor: RequestActor): Promise<OwnPasswordStatus> {
    return this.db.transaction(async tx => {
      const user = await this.account(tx, actor)
      return { passwordSet: Boolean(user.passwordHash), totpEnabled: user.totpEnabled }
    })
  }

  async change(actor: RequestActor, raw: OwnPasswordInput, ip: string | null) {
    const input = OwnPasswordInput.parse(raw)
    // Only a failed password/factor verification returns an error value, committing its throttle record.
    // All other errors throw, rolling back factors, password, proofs, sessions and the journal together.
    const outcome = await this.db.transaction(async tx => {
      const user = await this.account(tx, actor)
      if (!user.passwordHash) throw apiError(403, 'forbidden')
      const factorPresent = input.code !== undefined || input.recoveryCode !== undefined
      if (user.totpEnabled !== factorPresent) throw apiError(400, 'validation')
      let secret: string | null = null
      if (user.totpEnabled) {
        if (!this.key || !user.totpSecretEnc) throw unavailable()
        try { secret = decryptSecret(user.totpSecretEnc, this.key) } catch { throw unavailable() }
      }
      const problems = validatePasswordPolicy(input.newPassword, { login: user.login })
      if (problems.length) throw apiError(400, 'weak_password', { message: PASSWORD_PROBLEM_MESSAGES[problems[0]!], details: { problems } })
      const decision = await loginThrottle(tx, user.login, ip, Date.now())
      if (!decision.allowed) throw throttled(decision.retryAfterMs)
      if (!await verifyPassword(user.passwordHash, input.currentPassword)) {
        await recordLoginAttempt(tx, user.login, ip, false, Date.now())
        return { error: apiError(400, 'invalid_credentials', { message: 'Неверный текущий пароль' }) }
      }
      if (user.totpEnabled && !await verifySecondFactor(tx, user, secret, input, Date.now())) {
        await recordLoginAttempt(tx, user.login, ip, false, Date.now())
        return { error: apiError(400, 'invalid_code', { message: 'Неверный код' }) }
      }
      const passwordHash = await hashPassword(input.newPassword)
      const now = new Date()
      if (!await hasCurrentWebAccess(tx, actor, now)) throw apiError(401, 'unauthorized')
      await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id))
      await invalidatePasswordRecovery(tx, user.id, now)
      const removedSessionIds = await closeWebSessions(tx, user.id)
      const name = `${user.firstName} ${user.lastName}`
      await record(tx, {
        actor: { id: user.id, name }, action: 'user_sessions_revoked', target: { kind: 'user', id: user.id, name },
        basis: `самостоятельная смена пароля: текущий пароль${user.totpEnabled ? ' и второй фактор' : ''}`,
      })
      return { removedSessionIds }
    }).catch(error => {
      // Drizzle errors may contain SQL parameters, including a password hash. Keep them out of the generic HTTP logger.
      if (error instanceof ApiHttpError) throw error
      // A lost commit acknowledgement has an unknown outcome, unlike a known missing encryption configuration.
      throw apiError(503, 'internal', { message: 'Результат операции не подтверждён' })
    })
    if (outcome.error) throw outcome.error
    return { removedSessionIds: outcome.removedSessionIds! }
  }
}
