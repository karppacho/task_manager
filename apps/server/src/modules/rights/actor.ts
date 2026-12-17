import { effectiveRights, parseRightsMap, parseTaskVisibilityScope, type AdminRight, type Role, type TaskVisibilityScope, type UserDto } from '@task-manager/shared/model'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { units, users, type User } from '../../db/schema'
import { loadUserDto } from '../org/org'
import type { Conn } from '../tasks/repository'

/**
 * Who acts and with which admin rights: one mapping for every place that builds an actor — the session
 * (http/session.ts), an AI assistant's token (mcp/oauth-store.ts), the live channel (chats/hub.ts). Rights are read on
 * every request from the person's row and their department's, so a change takes effect at once.
 */

/** Select these with `.leftJoin(units, eq(units.id, users.unitId))`; actorFields() turns the row into an actor. */
export const actorColumns = {
  id: users.id,
  role: users.role,
  isAdmin: users.isAdmin,
  adminRights: users.adminRights,
  taskVisibilityScope: users.taskVisibilityScope,
  unitRights: units.adminRights,
}

export interface ActorRow {
  id: string
  role: Role
  isAdmin: boolean
  adminRights: unknown
  taskVisibilityScope?: unknown
  /** Null without a department. */
  unitRights: unknown
}

export interface ActorFields {
  id: string
  role: Role
  isAdmin: boolean
  rights: readonly AdminRight[]
  taskVisibilityScope?: TaskVisibilityScope
}

export function actorFields(row: ActorRow): ActorFields {
  const personal = parseRightsMap(row.adminRights)
  const rights = effectiveRights({
    role: row.role,
    isAdmin: row.isAdmin,
    personal,
    unit: parseRightsMap(row.unitRights),
  })
  const scope = personal.see_all_tasks === false && !rights.includes('see_all_tasks')
    ? parseTaskVisibilityScope(row.taskVisibilityScope) : null
  return { id: row.id, role: row.role, isAdmin: row.isAdmin, rights, ...(scope ? { taskVisibilityScope: scope } : {}) }
}

/** Active people by id with their rights; a disabled or unknown id is missing from the answer. */
export async function loadActors(conn: Conn, ids: readonly string[]): Promise<Map<string, ActorFields>> {
  if (ids.length === 0) return new Map()
  const rows = await conn
    .select(actorColumns)
    .from(users)
    .leftJoin(units, eq(units.id, users.unitId))
    .where(and(inArray(users.id, [...new Set(ids)]), isNull(users.disabledAt)))
  return new Map(rows.map((row) => [row.id, actorFields(row)]))
}

/** The viewer's own UserDto: the directory fields plus their rights (the directory never carries anyone's rights). */
export async function meDto(conn: Conn, row: User): Promise<UserDto> {
  const actor = (await loadActors(conn, [row.id])).get(row.id)
  return {
    ...await loadUserDto(conn, row),
    rights: [...(actor?.rights ?? [])],
    ...(actor?.taskVisibilityScope ? { taskVisibilityScope: actor.taskVisibilityScope } : {}),
  }
}
