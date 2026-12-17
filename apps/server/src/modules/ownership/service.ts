import { ConfirmOwnershipInput, parseTaskVisibilityScope, PreviewOwnershipInput, type OwnershipPreviewDto } from '@task-manager/shared/model'
import { eq, max } from 'drizzle-orm'
import { decryptSecret } from '../../auth'
import type { Db } from '../../db/client'
import { adminJournal, users } from '../../db/schema'
import { apiError, type ApiHttpError } from '../../http/errors'
import type { RequestActor } from '../../http/session'
import type { ServiceActor } from '../rights/service-actor'
import { assertLiveMcpCredential, type McpCredential } from '../../mcp/credential'
import { currentActor } from '../admin/guards'
import { basisOf, journalActor, record } from '../admin/journal'
import { loginThrottle, recordLoginAttempt, verifySecondFactor, type Tx } from '../auth/service'
import { lockAllUsers } from '../org/locks'
import { assertHeadInvariant } from '../structure/guards'
import { previewToken, structureSource, verifyPreview } from '../structure/preview'
import { planOwnership } from './plan'

export type OwnershipContext = { actor: RequestActor; ip: string | null; credential?: never }
  | { actor: ServiceActor; ip: string | null; credential: McpCredential }
const kind = 'ownership'
// The append-only journal prevents an old proof reviving after A→B→A restores the exact same staffing/role snapshot.
async function binding(tx: Tx, context: OwnershipContext, ownerId: string, targetUserId: string) {
  const [last] = await tx.select({ id: max(adminJournal.id) }).from(adminJournal).where(eq(adminJournal.action, 'ownership_transferred'))
  return { credential: context.credential ?? { kind: 'web', sessionId: context.actor.sessionId, webTokenId: context.actor.webTokenId ?? null },
    ownerId, targetUserId, ownershipVersion: last?.id ?? null }
}

/** Called after the same organization/user locks as other personnel writers; currentActor also rechecks the web session. */
async function ownerUnderLock(tx: Tx, context: OwnershipContext) {
  if (context.credential) {
    if ('sessionId' in context.actor) throw apiError(401, 'unauthorized')
    await assertLiveMcpCredential(tx, context.actor.id, context.credential)
  } else if (typeof context.actor.sessionId !== 'string' || !context.actor.sessionId) throw apiError(401, 'unauthorized')
  const actor = await currentActor(tx, context.actor)
  if (actor.role !== 'owner') throw apiError(403, 'forbidden', { message: 'Передать роль может только текущий собственник' })
  const [user] = await tx.select().from(users).where(eq(users.id, actor.id))
  if (!user || user.disabledAt) throw apiError(401, 'unauthorized')
  return user
}

export class OwnershipService {
  constructor(private readonly db: Db, private readonly key: Buffer | null) {}

  async preview(context: OwnershipContext, value: PreviewOwnershipInput): Promise<OwnershipPreviewDto> {
    const input = PreviewOwnershipInput.parse(value)
    return this.db.transaction(async (tx) => {
      await lockAllUsers(tx)
      const owner = await ownerUnderLock(tx, context)
      const source = await structureSource(tx)
      return { ...planOwnership(source, owner.id, input.targetUserId),
        previewToken: previewToken(owner.id, kind, source.source, await binding(tx, context, owner.id, input.targetUserId)) }
    })
  }

  async confirm(context: OwnershipContext, value: ConfirmOwnershipInput): Promise<void> {
    const input = ConfirmOwnershipInput.parse(value)
    const result = await this.db.transaction(async (tx): Promise<{ error?: ApiHttpError }> => {
      await lockAllUsers(tx)
      const owner = await ownerUnderLock(tx, context)
      const source = await structureSource(tx)
      verifyPreview(input.previewToken, owner.id, kind, source.source, await binding(tx, context, owner.id, input.targetUserId))
      const plan = planOwnership(source, owner.id, input.targetUserId)
      if (!plan.canConfirm) throw apiError(409, 'unit_head_conflict', {
        message: 'Сначала согласуйте структуру отделов: передача изменит подчинение их сотрудников',
        details: { reason: 'ownership_structure_conflict', conflicts: plan.conflicts },
      })
      if (!this.key) throw apiError(503, 'unavailable')
      if (!owner.totpEnabled || !owner.totpSecretEnc || !owner.passwordHash) throw apiError(403, 'forbidden', { message: 'Сначала настройте вход с двухфакторной проверкой' })
      const now = Date.now() // Never use a timestamp captured before waiting for the locks.
      const decision = await loginThrottle(tx, owner.login, context.ip, now)
      if (!decision.allowed) return { error: apiError(429, 'throttled', { retryAfterMs: decision.retryAfterMs }) }
      if (!await verifySecondFactor(tx, owner, decryptSecret(owner.totpSecretEnc, this.key), input, now)) {
        await recordLoginAttempt(tx, owner.login, context.ip, false, now)
        // Return so that the failed-attempt record commits; no roles, journal or second factor were consumed.
        return { error: apiError(400, 'invalid_code', { message: 'Неверный код' }) }
      }
      // The unique owner index is immediate. Demote first; the temporary gap remains private to this transaction.
      await tx.update(users).set({ role: 'member', isAdmin: true, managerId: input.targetUserId }).where(eq(users.id, owner.id))
      await tx.update(users).set({ role: 'owner', isAdmin: true, adminRights: {}, taskVisibilityScope: null, managerId: null }).where(eq(users.id, input.targetUserId))
      await assertHeadInvariant(tx)
      const clearedScope = parseTaskVisibilityScope(source.people.find((person) => person.id === input.targetUserId)?.taskVisibilityScope)
      await record(tx, { actor: await journalActor(tx, owner.id), action: 'ownership_transferred',
        target: { kind: 'user', id: plan.newOwner.id, name: plan.newOwner.name }, basis: basisOf('owner'),
        before: { ownerId: plan.oldOwner.id, ownerName: plan.oldOwner.name, accounts: plan.accountChanges.map((change) => ({
          userId: change.userId, ...change.before,
          ...(clearedScope && change.userId === input.targetUserId ? { taskVisibility: { mode: 'selected', scope: clearedScope } } : {}),
        })) },
        after: { ownerId: plan.newOwner.id, ownerName: plan.newOwner.name, accounts: plan.accountChanges.map((change) => ({ userId: change.userId, ...change.after })) } })
      return {}
    })
    if (result.error) throw result.error
  }
}
