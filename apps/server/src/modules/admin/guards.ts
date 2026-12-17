import {
  ADMIN_RIGHT_KEYS,
  effectiveRights,
  outranks,
  parseRightsMap,
  parseTaskVisibilityScope,
  rightsOf,
  RIGHTS_CHANGE_MESSAGES,
  type AccountTarget,
  type AdminRight,
  type RightsChangeTarget,
  type RightsHolder,
  type RightsMap,
} from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { units, users, type User } from '../../db/schema'
import { apiError } from '../../http/errors'
import { loadActors, type ActorFields } from '../rights/actor'
import { assertLiveWebSession } from '../auth/web-sessions'
import type { Conn } from '../tasks/repository'

/** Pieces of the rules about rights that people and admin services share (rights.ts holds the pure ones). */

export const forbidden = (message: string) => apiError(403, 'forbidden', { message })

/** What a department grants everyone in it (nothing without one). */
export async function unitRightsMap(conn: Conn, unitId: string | null): Promise<RightsMap> {
  if (!unitId) return {}
  const [row] = await conn.select({ adminRights: units.adminRights }).from(units).where(eq(units.id, unitId))
  return parseRightsMap(row?.adminRights)
}

type HolderRow = Pick<User, 'id' | 'role' | 'isAdmin' | 'adminRights' | 'unitId' | 'taskVisibilityScope'>

/** A person as the rights rules see them, disabled or not: the rights in effect from their row and their department. */
export async function holderOf(conn: Conn, user: HolderRow): Promise<RightsChangeTarget> {
  const unit = await unitRightsMap(conn, user.unitId)
  const rights = effectiveRights({ role: user.role, isAdmin: user.isAdmin, personal: parseRightsMap(user.adminRights), unit })
  return { id: user.id, role: user.role, isAdmin: user.isAdmin, rights,
    taskVisibilityScope: parseTaskVisibilityScope(user.taskVisibilityScope) ?? undefined }
}

/**
 * The target of blocking, returning or «Сбросить вход» (checkAccountAction): their rights in effect, and whether the
 * account was ever used — a password is set, or someone has signed in. Such an account is handed over by a reset.
 */
export async function accountTargetOf(conn: Conn, user: HolderRow & Pick<User, 'passwordHash' | 'lastLoginAt'>): Promise<AccountTarget> {
  return { ...(await holderOf(conn, user)), inUse: user.passwordHash !== null || user.lastLoginAt !== null }
}

/**
 * The acting person with the rights they hold now. A request carries those of its start; the transaction that hands
 * out rights asks again after it holds the locks, so a right taken away meanwhile is not used. Browser actors also recheck
 * their live session under the user's row lock, serializing existing guarded writes against web-session revocation.
 */
export async function currentActor<A extends { id: string }>(
  conn: Conn,
  actor: A,
): Promise<A & ActorFields> {
  await assertLiveWebSession(conn, actor)
  const fresh = (await loadActors(conn, [actor.id])).get(actor.id)
  if (!fresh) throw apiError(401, 'unauthorized')
  return { ...actor, ...fresh, taskVisibilityScope: fresh.taskVisibilityScope }
}

const UNIT_RIGHTS_MESSAGE = 'Отдел выдаёт права, которых нет у вас: переводить сотрудника в него или из него нельзя'

/**
 * Putting a person into a department, or taking them out, changes the rights they hold when the department grants
 * any. That is handing out or taking away rights, so the rules of handing them out apply (decision 2): nobody out of the
 * actor's reach — a person who holds a right the actor lacks, or is an administrator and the actor is not — and only
 * rights the actor holds. A person whose rights stay the same (the owner, an administrator, a department that grants
 * nothing) is a plain move.
 */
export async function assertUnitMoveAllowed(
  conn: Conn,
  actor: RightsHolder,
  person: Pick<HolderRow, 'role' | 'isAdmin' | 'adminRights'> & Partial<Pick<HolderRow, 'taskVisibilityScope'>>,
  from: string | null,
  to: string | null,
): Promise<void> {
  if (from === to) return
  const base = { role: person.role, isAdmin: person.isAdmin, personal: parseRightsMap(person.adminRights) }
  const rightsBefore = effectiveRights({ ...base, unit: await unitRightsMap(conn, from) })
  const before = new Set(rightsBefore)
  const after = new Set(effectiveRights({ ...base, unit: await unitRightsMap(conn, to) }))
  const changed = ADMIN_RIGHT_KEYS.filter((right) => before.has(right) !== after.has(right))
  if (changed.length === 0) return
  const taskVisibilityScope = parseTaskVisibilityScope(person.taskVisibilityScope) ?? undefined
  if (outranks({ role: person.role, isAdmin: person.isAdmin, rights: rightsBefore, taskVisibilityScope }, actor)) {
    throw forbidden(RIGHTS_CHANGE_MESSAGES.stronger)
  }
  const mine = new Set(rightsOf(actor))
  if (changed.some((right) => !mine.has(right))) throw forbidden(UNIT_RIGHTS_MESSAGE)
}

/**
 * The department’s people whose rights in effect change when the rights it grants change by `changed`: not the owner and
 * not administrators (they hold everything), and not those whose own setting already decides the right — their «да» or
 * «нет». Disabled people are in: the rights wait for them. `unit` is what the department grants now.
 */
async function membersAffectedByUnit(
  conn: Conn,
  unitId: string,
  unit: RightsMap,
  changed: readonly AdminRight[],
): Promise<{ name: string; holder: RightsChangeTarget }[]> {
  const rows = await conn
    .select({
      id: users.id, role: users.role, isAdmin: users.isAdmin, adminRights: users.adminRights,
      taskVisibilityScope: users.taskVisibilityScope, firstName: users.firstName, lastName: users.lastName,
    })
    .from(users)
    .where(eq(users.unitId, unitId))
  const affected: { name: string; holder: RightsChangeTarget }[] = []
  for (const row of rows) {
    if (row.role === 'owner' || row.isAdmin) continue
    const personal = parseRightsMap(row.adminRights)
    if (!changed.some((right) => personal[right] === undefined)) continue
    const rights = effectiveRights({ role: row.role, isAdmin: row.isAdmin, personal, unit })
    const taskVisibilityScope = parseTaskVisibilityScope(row.taskVisibilityScope) ?? undefined
    affected.push({
      name: `${row.firstName} ${row.lastName}`,
      holder: { id: row.id, role: row.role, isAdmin: row.isAdmin, rights, taskVisibilityScope },
    })
  }
  return affected
}

/**
 * A department's rights, changed or deleted, change what its people hold — so they are not for changing when one of those
 * people is out of the actor's reach (outranks): someone who holds a right the actor lacks. That is the rule of handing
 * out rights (decision 2) seen from the department's side; it cannot be walked around through the department (security
 * review 30.10). Refuses with the name of the first such person.
 */
export async function assertNoStrongerMembers(
  conn: Conn,
  actor: RightsHolder,
  unitId: string,
  unit: RightsMap,
  changed: readonly AdminRight[],
): Promise<void> {
  if (changed.length === 0) return
  const stronger = (await membersAffectedByUnit(conn, unitId, unit, changed)).find(({ holder }) => outranks(holder, actor))
  if (stronger) {
    throw forbidden(`В отделе есть сотрудник с правами, которых нет у вас (${stronger.name}): менять права отдела нельзя`)
  }
}
