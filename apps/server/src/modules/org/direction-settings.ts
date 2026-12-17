import { asc } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { users } from '../../db/schema'
import { currentActor, forbidden } from '../admin/guards'
import type { ServiceActor } from '../rights/service-actor'
import { lockStructure } from './locks'
import type { DirectionSettingsPerson } from '@task-manager/shared/model'

/** Privileged settings preview needs the full hierarchy even if the administrator's personal tree is scoped. */
export async function loadDirectionSettings(db: Db, actor: ServiceActor): Promise<DirectionSettingsPerson[]> {
  return db.transaction(async tx => {
    await lockStructure(tx, 'read')
    const me = await currentActor(tx, actor)
    if (me.role !== 'owner' && !me.isAdmin) throw forbidden('Направления настраивает собственник или администратор')
    const rows = await tx.select({ id: users.id, role: users.role, managerId: users.managerId, isDirectionRoot: users.isDirectionRoot,
      firstName: users.firstName, lastName: users.lastName, disabledAt: users.disabledAt })
      .from(users).orderBy(asc(users.lastName), asc(users.firstName), asc(users.id))
    return rows.map(({ disabledAt, ...row }) => ({ ...row, disabled: disabledAt !== null }))
  })
}
