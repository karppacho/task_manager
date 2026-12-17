import { accountActionMessage, checkAccountAction, hasRight, type PendingInviteDto } from '@task-manager/shared/model'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { invites, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { ServiceActor } from '../rights/service-actor'
import { accountTargetOf, currentActor, forbidden } from '../admin/guards'
import { basisOf, journalActor, record, rightBasis } from '../admin/journal'
import { isUuid } from '../auth/service'
import { lockAllUsers, lockStructure } from '../org/locks'

const gone = () => apiError(410, 'invite_invalid', { message: 'Приглашение уже не ожидает регистрации — обновите список' })

/** Links awaiting registration, under the same target rules as reissuing an invitation (including an administrator's access reset). */
export async function listPendingInvites(db: Db, actor: ServiceActor): Promise<PendingInviteDto[]> {
  return db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    const me = await currentActor(tx, actor)
    if (!hasRight(me, 'invite')) throw forbidden('Нет права приглашать сотрудников')
    // Explicit invite fields: neither the hash nor any password-link row is read by the registry.
    const rows = await tx.select({
      id: invites.id,
      createdAt: invites.createdAt,
      expiresAt: invites.expiresAt,
      createdBy: invites.createdBy,
      user: users,
    }).from(invites).innerJoin(users, eq(users.id, invites.userId)).where(and(
      eq(invites.kind, 'invite'),
      isNull(invites.usedAt),
      gt(invites.expiresAt, new Date()),
      isNull(users.disabledAt),
      isNull(users.passwordHash),
      eq(users.totpEnabled, false),
    )).orderBy(desc(invites.createdAt), desc(invites.id))
    const result: PendingInviteDto[] = []
    for (const row of rows) {
      if (checkAccountAction(me, await accountTargetOf(tx, row.user), 'reissue')) continue
      result.push({
        id: row.id,
        userId: row.user.id,
        login: row.user.login,
        firstName: row.user.firstName,
        lastName: row.user.lastName,
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        createdBy: row.createdBy,
        linkDelivery: 'manual',
      })
    }
    return result
  })
}

/** Revoke exactly the displayed invite, without resetting credentials or touching a newer link. */
export async function revokePendingInvite(db: Db, actor: ServiceActor, id: string): Promise<void> {
  if (!isUuid(id)) throw gone()
  await db.transaction(async (tx) => {
    // Acceptance locks the user before the invitation too. Losing that race either finds a completed account here,
    // or makes acceptance's conditional update fail and roll back its credentials, sessions and onboarding.
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const [row] = await tx.select({ user: users }).from(invites).innerJoin(users, eq(users.id, invites.userId)).where(and(
      eq(invites.id, id),
      eq(invites.kind, 'invite'),
      isNull(invites.usedAt),
      gt(invites.expiresAt, new Date()),
      isNull(users.disabledAt),
      isNull(users.passwordHash),
      eq(users.totpEnabled, false),
    ))
    if (!row) throw gone()
    const account = await accountTargetOf(tx, row.user)
    const refused = checkAccountAction(me, account, 'reissue')
    if (refused) throw forbidden(accountActionMessage('reissue', refused))
    const removed = await tx.delete(invites).where(and(eq(invites.id, id), eq(invites.kind, 'invite'), isNull(invites.usedAt)))
      .returning({ id: invites.id })
    if (!removed.length) throw gone()
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'invite_revoked',
      target: { kind: 'user', id: row.user.id, name: `${row.user.firstName} ${row.user.lastName}` },
      before: { inviteId: id, status: 'pending' },
      after: { inviteId: id, status: 'revoked' },
      basis: basisOf(account.inUse ? (me.role === 'owner' ? 'owner' : 'admin') : rightBasis(me, 'invite')),
    })
  })
}
