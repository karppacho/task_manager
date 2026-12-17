import { buildOrg, canAssign, type DirectoryResponse, type Org, type UserDto } from '@task-manager/shared/model'
import { asc, inArray, sql } from 'drizzle-orm'
import { divisionOffices, divisions, offices, positions, unitDivisions, units, userDivisions, users, type User } from '../../db/schema'
import type { Conn } from '../tasks/repository'
import { lockStructure } from './locks'

// People and the company tree, shared by every module.

/** The columns of a users row that a UserDto is made of. The rest of the row (the password hash, the code's secret...) stays in the database. */
const userDtoColumns = {
  id: users.id,
  login: users.login,
  firstName: users.firstName,
  lastName: users.lastName,
  role: users.role,
  managerId: users.managerId,
  isDirectionRoot: users.isDirectionRoot,
  jobTitle: users.jobTitle,
  positionId: users.positionId,
  unitId: users.unitId,
  divisionScope: users.divisionScope,
  officeId: users.officeId,
  phone: users.phone,
  email: users.email,
  lastLoginAt: users.lastLoginAt,
  isAdmin: users.isAdmin,
  disabledAt: users.disabledAt,
  avatarKey: users.avatarKey,
  avatarUpdatedAt: users.avatarUpdatedAt,
  workSchedule: users.workSchedule,
}
type UserDtoRow = Pick<User, keyof typeof userDtoColumns>

/** The only place where a users row becomes a UserDto. */
export function toUserDto(row: UserDtoRow, placement: { divisionIds: string[]; headedUnitIds: string[] }): UserDto {
  return {
    id: row.id,
    login: row.login,
    firstName: row.firstName,
    lastName: row.lastName,
    role: row.role,
    managerId: row.managerId,
    isDirectionRoot: row.isDirectionRoot,
    jobTitle: row.jobTitle,
    positionId: row.positionId,
    unitId: row.unitId,
    divisionScope: row.divisionScope,
    divisionIds: placement.divisionIds,
    headedUnitIds: placement.headedUnitIds,
    officeId: row.officeId,
    phone: row.phone,
    email: row.email,
    lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
    isAdmin: row.isAdmin,
    disabled: row.disabledAt !== null,
    avatarVersion: row.avatarKey && row.avatarUpdatedAt ? String(row.avatarUpdatedAt.getTime()) : null,
    workSchedule: row.workSchedule ?? null,
  }
}

/** Fixed query count for a directory; never load membership one person at a time. */
export async function loadUserDtos(conn: Conn, rows?: readonly Pick<User, 'id'>[]): Promise<UserDto[]> {
  if (rows?.length === 0) return []
  // One statement snapshot: a concurrent scope/list change cannot mix a previous row with new links.
  // Callers' old mutation/auth rows supply ids only; all public fields are projected afresh together.
  const projected = await conn.select({ ...userDtoColumns,
    divisionIds: sql<string[]>`ARRAY(SELECT division_id::text FROM ${userDivisions} WHERE user_id = "users"."id" ORDER BY division_id)`,
    headedUnitIds: sql<string[]>`ARRAY(SELECT id::text FROM ${units} WHERE head_user_id = "users"."id" ORDER BY id)`,
  }).from(users).where(rows ? inArray(users.id, rows.map((row) => row.id)) : undefined)
    .orderBy(sql`${users.disabledAt} IS NOT NULL`, asc(users.lastName), asc(users.firstName))
  return projected.map((row) => toUserDto(row, row))
}

/** Single-person mutation/auth response: preserve membership and leadership just like the directory. */
export async function loadUserDto(conn: Conn, row: UserDtoRow): Promise<UserDto> {
  return (await loadUserDtos(conn, [row]))[0]!
}

/** A mutation response follows the same reporting-line boundary as a card and a directory search. */
export async function loadUserDtoFor(conn: Conn, row: UserDtoRow, viewerId: string): Promise<UserDto> {
  if ('$client' in conn) return conn.transaction(async tx => {
    await lockStructure(tx, 'read')
    return loadUserDtoFor(tx, row, viewerId)
  })
  const org = await loadOrg(conn)
  return projectPerson(await loadUserDto(conn, row), org, org.viewerScopeOf(viewerId))
}

export function projectPerson(user: UserDto, org: Org, scope: ReadonlySet<string>): UserDto {
  const manager = org.managerOf(user.id)
  const managerId = scope.has(user.id) && manager && scope.has(manager) ? manager : null
  return user.managerId === managerId ? user : { ...user, managerId }
}

/** The company tree; about a hundred people, so one small query per request is fine. */
export async function loadOrg(conn: Conn): Promise<Org> {
  const rows = await conn
    .select({ id: users.id, role: users.role, managerId: users.managerId, disabledAt: users.disabledAt,
      isDirectionRoot: users.isDirectionRoot, officeId: users.officeId, unitId: users.unitId })
    .from(users)
  return buildOrg(rows.map((row) => ({ ...row, disabled: row.disabledAt !== null })))
}

/** Names and contact details stay searchable across the company. Reporting lines belong to the visible tree. */
export function projectDirectory(directory: DirectoryResponse, viewerId: string, org = buildOrg(directory.users)): DirectoryResponse {
  const scope = org.viewerScopeOf(viewerId)
  const viewer = directory.users.find(user => user.id === viewerId)
  const rootId = org.directionRootOf(viewerId)
  const users = directory.users.map(user => projectPerson(user, org, scope))
  const people = users.filter(user => scope.has(user.id))
  const unitIds = new Set(people.flatMap(user => user.unitId ? [user.unitId, ...user.headedUnitIds] : user.headedUnitIds))
  const officeIds = new Set(people.flatMap(user => user.officeId ? [user.officeId] : []))
  const divisionIds = new Set(people.flatMap(user => user.divisionIds))
  const allDivisions = people.some(user => user.divisionScope === 'all')
  for (const office of directory.offices) if (officeIds.has(office.id)) for (const id of office.divisionIds) divisionIds.add(id)
  const wholeCompany = org.has(viewerId) && rootId === null
  return { ...directory, users,
    units: directory.units.map(unit => unit.headUserId && !scope.has(unit.headUserId) ? { ...unit, headUserId: null } : unit),
    tree: { rootId, userIds: people.map(user => user.id),
      assignableUserIds: viewer ? users.filter(user => canAssign(viewer, user.id, org)).map(user => user.id) : [],
      unitIds: directory.units.filter(unit => wholeCompany || unitIds.has(unit.id)).map(unit => unit.id),
      officeIds: directory.offices.filter(office => wholeCompany || officeIds.has(office.id)).map(office => office.id),
      divisionIds: directory.divisions.filter(division => wholeCompany || allDivisions || divisionIds.has(division.id)).map(division => division.id) },
  }
}

/**
 * Users (active first, then by name), positions, units and offices. Disabled users are included for every
 * viewer, flagged `disabled: true`: old tasks still reference them and must show their names.
 * `buildOrg(directory.users)` gives the tree without another query. Nobody's admin rights are in it.
 */
export async function loadDirectory(conn: Conn): Promise<DirectoryResponse> {
  // A Db owns $client; a transaction is already inside its caller's snapshot/organization lock.
  // Never add a shared lock after a caller's user/task row locks, or upgrade SHARED to EXCLUSIVE.
  if ('$client' in conn) return conn.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    return loadDirectory(tx)
  })
  // Sequential: `conn` may be a transaction (one pg client).
  const userRows = await loadUserDtos(conn)
  const positionRows = await conn
    .select({ id: positions.id, name: positions.name })
    .from(positions)
    .orderBy(asc(positions.sort), asc(positions.name))
  return { users: userRows, positions: positionRows, ...await loadCompanyStructure(conn) }
}

/** Shared directory projection; includes archived references so historical context remains resolvable. */
export async function loadCompanyStructure(conn: Conn): Promise<Pick<DirectoryResponse, 'divisions' | 'units' | 'offices'>> {
  // All three related lists and their links share one statement snapshot. Explicit fields keep rights/secrets out.
  const result = await conn.execute<Pick<DirectoryResponse, 'units' | 'offices' | 'divisions'>>(sql`SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', u.id, 'name', u.name, 'divisionScope', u.division_scope, 'headUserId', u.head_user_id,
      'divisionIds', coalesce((SELECT jsonb_agg(ud.division_id ORDER BY ud.division_id)
        FROM ${unitDivisions} ud WHERE ud.unit_id = u.id), '[]'::jsonb)) ORDER BY u.sort, u.name)
      FROM ${units} u), '[]'::jsonb) AS units,
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', o.id, 'name', o.name, 'address', o.address,
      'divisionIds', coalesce((SELECT jsonb_agg(dof.division_id ORDER BY dof.division_id)
        FROM ${divisionOffices} dof WHERE dof.office_id = o.id), '[]'::jsonb)) ORDER BY o.sort, o.name)
      FROM ${offices} o), '[]'::jsonb) AS offices,
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', d.id, 'name', d.name, 'sort', d.sort, 'archivedAt', d.archived_at,
      'officeIds', coalesce((SELECT jsonb_agg(dof.office_id ORDER BY dof.office_id)
        FROM ${divisionOffices} dof WHERE dof.division_id = d.id), '[]'::jsonb)) ORDER BY d.sort, d.name)
      FROM ${divisions} d), '[]'::jsonb) AS divisions`)
  const row = result.rows[0]!
  return { ...row, divisions: row.divisions.map((division) => ({ ...division,
    archivedAt: division.archivedAt === null ? null : new Date(division.archivedAt).toISOString(),
  })) }
}
