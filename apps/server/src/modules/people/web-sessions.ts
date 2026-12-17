import { accountActionMessage, checkAccountAction } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { ServiceActor } from '../rights/service-actor'
import { accountTargetOf, currentActor, forbidden } from '../admin/guards'
import { basisOf, journalActor, record } from '../admin/journal'
import { isUuid } from '../auth/service'
import { closeWebSessions } from '../auth/web-sessions'
import { lockAllUsers } from '../org/locks'

/** Administrative web-only reset. The journal and revocation commit together; the caller closes the returned sessions afterwards. */
export async function revokeUserWebSessions(db: Db, actor: ServiceActor, id: string): Promise<string[]> {
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    if (!isUuid(id)) throw apiError(404, 'not_found')
    const [target] = await tx.select().from(users).where(eq(users.id, id))
    if (!target) throw apiError(404, 'not_found')
    const refused = checkAccountAction(me, await accountTargetOf(tx, target), 'sessions')
    if (refused) throw forbidden(accountActionMessage('sessions', refused))
    if (target.disabledAt) throw apiError(409, 'conflict', { message: 'Пользователь отключён' })
    const removed = await closeWebSessions(tx, id)
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'user_sessions_revoked',
      target: { kind: 'user', id, name: `${target.firstName} ${target.lastName}` },
      basis: basisOf(me.role === 'owner' ? 'owner' : 'admin'),
    })
    return removed
  })
}
