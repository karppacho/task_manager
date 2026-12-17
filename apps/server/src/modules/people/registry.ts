import { buildOrg, canSeeAdminSection, type AdminUsersDto } from '@task-manager/shared/model'
import { sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { users } from '../../db/schema'
import { apiError } from '../../http/errors'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { loadUserDtos, projectPerson } from '../org/org'
import type { ServiceActor } from '../rights/service-actor'
import type { Conn } from '../tasks/repository'

/** Only a yes/no crosses this boundary; hashes are neither loaded nor exposed. Shared with MCP directory reads. */
export async function peopleSignInState(conn: Conn): Promise<Map<string, boolean>> {
  const rows = await conn.select({ id: users.id,
    set: sql<boolean>`${users.passwordHash} IS NOT NULL AND ${users.totpEnabled}`,
  }).from(users)
  return new Map(rows.map(row => [row.id, row.set]))
}

/** The administrative registry uses the public directory projection and two batch reads, regardless of employee count. */
export async function loadAdminUsers(db: Db, actor: ServiceActor): Promise<AdminUsersDto> {
  return db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    const me = await currentActor(tx, actor)
    if (!canSeeAdminSection(me)) throw apiError(403, 'forbidden')
    const people = await loadUserDtos(tx)
    const signIn = await peopleSignInState(tx)
    const org = buildOrg(people)
    const scope = org.viewerScopeOf(me.id)
    return { users: people.map(user => ({ user: projectPerson(user, org, scope), signInSet: signIn.get(user.id) ?? false })) }
  })
}
