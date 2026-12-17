import {
  ADMIN_RIGHT_KEYS,
  buildOrg,
  checkRightsChange,
  checkUnitRightsChange,
  effectiveRights,
  hasRight,
  parseRightsMap,
  parseTaskVisibilityScope,
  rightsOf,
  sameTaskVisibilityScope,
  RIGHTS_CHANGE_MESSAGES,
  type AdminRight,
  type FillOfficesResultDto,
  type JournalAction,
  type JournalEntryDto,
  type JournalPageDto,
  type JournalQuery,
  type JournalTargetKind,
  type PersonRightsDto,
  type PlaceDto,
  type PlacesDto,
  type RightsMap,
  type SetPersonRightsInput,
  type TaskVisibilityScope,
  type TaskVisibilitySetting,
} from '@task-manager/shared/model'
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lt, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { adminJournal, offices, taskAudienceOffices, taskAudienceUnits, units, users, type User } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { ServiceActor } from '../rights/service-actor'
import { lockAllUsers, lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { isUuid, type Conn } from '../tasks/repository'
import { assertNoStrongerMembers, currentActor, forbidden, holderOf, unitRightsMap } from './guards'
import { basisOf, journalActor, record, rightBasis } from './journal'
import { recordMcpExecution } from '../../mcp/execution'

/**
 * The «Администрирование» logic (contract: packages/shared/src/model/admin.ts): a person's rights, a department's
 * rights, departments and offices, the filling of offices, the journal. Every write is one transaction with its journal
 * entry; the rights it needs are read again inside it, after the locks (users first, in id order, then the place).
 */

const notFound = (message = 'Не найдено') => apiError(404, 'not_found', { message })

/** SQLSTATE of a driver error (drizzle wraps the pg error in `cause`). */
function pgCode(error: unknown): { code?: string } {
  const e = error as { code?: string; cause?: { code?: string } } | null
  return { code: e?.cause?.code ?? e?.code }
}

const nameTaken = () => apiError(409, 'name_taken', { message: 'Такое название уже есть' })

async function loadUser(conn: Conn, id: string): Promise<User> {
  if (!isUuid(id)) throw notFound('Сотрудник не найден')
  const [row] = await conn.select().from(users).where(eq(users.id, id))
  if (!row) throw notFound('Сотрудник не найден')
  return row
}

// ---------- a person's rights ----------

function taskVisibilitySetting(personal: RightsMap, scope: TaskVisibilityScope | null): TaskVisibilitySetting {
  if (personal.see_all_tasks === true) return { mode: 'all' }
  if (scope) return { mode: 'selected', scope }
  return { mode: personal.see_all_tasks === false ? 'default' : 'inherit' }
}

function personRights(user: User, unit: RightsMap): PersonRightsDto {
  const personal = parseRightsMap(user.adminRights)
  const scope = parseTaskVisibilityScope(user.taskVisibilityScope)
  return {
    userId: user.id,
    isAdmin: user.isAdmin,
    personal,
    ...(scope ? { taskVisibility: { mode: 'selected', scope } } : {}),
    fromUnit: ADMIN_RIGHT_KEYS.filter((right) => unit[right] === true),
    effective: effectiveRights({ role: user.role, isAdmin: user.isAdmin, personal, unit }),
  }
}

export async function loadPersonRights(conn: Conn, userId: string): Promise<PersonRightsDto> {
  const user = await loadUser(conn, userId)
  return personRights(user, await unitRightsMap(conn, user.unitId))
}

export async function loadPersonRightsFor(conn: Conn, actor: ServiceActor, userId: string): Promise<PersonRightsDto> {
  if ('$client' in conn) return conn.transaction(async tx => {
    await lockStructure(tx, 'read')
    return loadPersonRightsFor(tx, actor, userId)
  })
  const me = await currentActor(conn, actor)
  if (!hasRight(me, 'grant_rights') && !(await loadOrg(conn)).isBelow(userId, me.id)) throw forbidden(RIGHTS_CHANGE_MESSAGES.no_right)
  return loadPersonRights(conn, userId)
}

async function assertScopePlacesExist(conn: Conn, scope: TaskVisibilityScope): Promise<void> {
  const existingUnits = scope.unitIds.length
    ? await conn.select({ id: units.id }).from(units).where(inArray(units.id, scope.unitIds))
    : []
  const existingOffices = scope.officeIds.length
    ? await conn.select({ id: offices.id }).from(offices).where(inArray(offices.id, scope.officeIds))
    : []
  if (existingUnits.length !== scope.unitIds.length || existingOffices.length !== scope.officeIds.length) {
    throw apiError(400, 'validation', { message: 'Один из выбранных отделов или офисов не найден' })
  }
}

/**
 * Right 10: sets (true / false) or removes (null = follow the department) the person's own settings of the rights
 * named in the input; the rest stay. checkRightsChange decides, with the rights as they are now: not one's own, not the
 * owner's, nobody who holds what the actor does not, and only rights the actor holds — also when taking one away.
 */
export async function setPersonRights(db: Db, actor: ServiceActor, userId: string, input: SetPersonRightsInput): Promise<PersonRightsDto> {
  const setting = input.taskVisibility
  if (setting && input.rights.see_all_tasks !== undefined) {
    throw apiError(400, 'validation', { message: 'Укажите один режим видимости задач' })
  }
  const rights = setting
    ? { ...input.rights, see_all_tasks: setting.mode === 'inherit' ? null : setting.mode === 'all' }
    : input.rights
  const selected = setting?.mode === 'selected' ? parseTaskVisibilityScope(setting.scope) : null
  if (setting?.mode === 'selected' && !selected) {
    throw apiError(400, 'validation', { message: 'Укажите отделы и офисы для доступа к задачам' })
  }
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const user = await loadUser(tx, userId)
    const old = parseRightsMap(user.adminRights)
    const oldScope = parseTaskVisibilityScope(user.taskVisibilityScope)
    const scope = rights.see_all_tasks === undefined ? oldScope : selected
    const scopeChanged = !sameTaskVisibilityScope(oldScope, scope)
    const next: RightsMap = { ...old }
    for (const right of ADMIN_RIGHT_KEYS) {
      const value = rights[right]
      if (value === undefined) continue
      if (value === null) delete next[right]
      else next[right] = value
    }
    const changed = ADMIN_RIGHT_KEYS.filter((right) => old[right] !== next[right] || (right === 'see_all_tasks' && scopeChanged))

    const isReport = (await loadOrg(tx)).isBelow(userId, me.id)
    const refused = checkRightsChange(me, await holderOf(tx, user), { rights: changed }, isReport)
    if (refused) throw forbidden(RIGHTS_CHANGE_MESSAGES[refused])
    const unit = await unitRightsMap(tx, user.unitId)
    if (changed.length === 0) {
      await recordMcpExecution(tx, [])
      return personRights(user, unit)
    }
    // An administrator holds every right and keeps no settings of their own (a CHECK of the table).
    if (user.isAdmin) {
      throw apiError(409, 'conflict', { message: 'У администратора нет личных настроек: сначала снимите «Администратора»' })
    }
    if (scopeChanged && scope) await assertScopePlacesExist(tx, scope)

    const before: RightsMap = {}
    const after: RightsMap = {}
    for (const right of changed) {
      if (old[right] !== undefined) before[right] = old[right]
      if (next[right] !== undefined) after[right] = next[right]
    }
    const changesVisibility = changed.includes('see_all_tasks')
    const [row] = await tx.update(users).set({
      adminRights: next,
      ...(changesVisibility ? { taskVisibilityScope: scope } : {}),
    }).where(eq(users.id, user.id)).returning()
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'rights_changed',
      target: { kind: 'user', id: user.id, name: `${user.firstName} ${user.lastName}` },
      before: { rights: before, ...(changesVisibility ? { taskVisibility: taskVisibilitySetting(old, oldScope) } : {}) },
      after: { rights: after, ...(changesVisibility ? { taskVisibility: taskVisibilitySetting(next, scope) } : {}) },
      basis: basisOf(!hasRight(me, 'grant_rights') && isReport ? 'tree' : rightBasis(me, 'grant_rights')),
    })
    return personRights(row!, unit)
  })
}

// ---------- departments and offices ----------

type PlaceKind = 'unit' | 'office'

const KINDS = {
  unit: { table: units, column: users.unitId, kind: 'unit' as JournalTargetKind, created: 'unit_created', renamed: 'unit_renamed', deleted: 'unit_deleted' },
  office: { table: offices, column: users.officeId, kind: 'office' as JournalTargetKind, created: 'office_created', renamed: 'office_renamed', deleted: 'office_deleted' },
} as const satisfies Record<PlaceKind, { table: unknown; column: unknown; kind: JournalTargetKind; created: JournalAction; renamed: JournalAction; deleted: JournalAction }>

/** Active people in each department / office. */
async function peopleCounts(conn: Conn, kind: PlaceKind): Promise<Map<string, number>> {
  const { column } = KINDS[kind]
  const rows = await conn
    .select({ id: column, people: count() })
    .from(users)
    .where(and(isNotNull(column), isNull(users.disabledAt)))
    .groupBy(column)
  return new Map(rows.map((row) => [row.id!, row.people]))
}

const grantedBy = (map: unknown): AdminRight[] => {
  const parsed = parseRightsMap(map)
  return ADMIN_RIGHT_KEYS.filter((right) => parsed[right] === true)
}

/** GET /admin/places: departments (with the rights they grant) and offices, each with the active people in it. */
export async function loadPlaces(conn: Conn): Promise<PlacesDto> {
  const unitRows = await conn.select().from(units).orderBy(asc(units.sort), asc(units.name))
  const officeRows = await conn.select().from(offices).orderBy(asc(offices.sort), asc(offices.name))
  const unitPeople = await peopleCounts(conn, 'unit')
  const officePeople = await peopleCounts(conn, 'office')
  return {
    units: unitRows.map((row) => ({ id: row.id, name: row.name, sort: row.sort, people: unitPeople.get(row.id) ?? 0, rights: grantedBy(row.adminRights) })),
    offices: officeRows.map((row) => ({ id: row.id, name: row.name, sort: row.sort, people: officePeople.get(row.id) ?? 0 })),
  }
}

async function loadPlace(conn: Conn, kind: PlaceKind, id: string): Promise<PlaceDto> {
  const { units: unitList, offices: officeList } = await loadPlaces(conn)
  const found = (kind === 'unit' ? unitList : officeList).find((place) => place.id === id)
  if (!found) throw notFound()
  return found
}

/** Right 6: a new department or office at the end of the list; 409 name_taken when the name is in use (case and spaces do not count). */
export async function createPlace(db: Db, actor: ServiceActor, kind: PlaceKind, name: string): Promise<PlaceDto> {
  const info = KINDS[kind]
  try {
    const id = await db.transaction(async (tx) => {
      await lockAllUsers(tx)
      actor = await currentActor(tx, actor)
      if (!hasRight(actor, 'manage_units')) throw forbidden('Нет права вести структуру компании')
      const [last] = await tx.select({ top: sql<number>`coalesce(max(${info.table.sort}), 0)`.mapWith(Number) }).from(info.table)
      const [row] = await tx
        .insert(info.table)
        .values({ name, sort: (last?.top ?? 0) + 10 })
        .returning({ id: info.table.id })
      await record(tx, {
        actor: await journalActor(tx, actor.id),
        action: info.created,
        target: { kind: info.kind, id: row!.id, name },
        after: { name },
        basis: basisOf(rightBasis(actor, 'manage_units')),
      })
      return row!.id
    })
    return await loadPlace(db, kind, id)
  } catch (error) {
    if (pgCode(error).code === '23505') throw nameTaken()
    throw error
  }
}

/** Right 6: renames; the same name (as written) is no change and no entry. */
export async function renamePlace(db: Db, actor: ServiceActor, kind: PlaceKind, id: string, name: string): Promise<PlaceDto> {
  const info = KINDS[kind]
  if (!isUuid(id)) throw notFound()
  try {
    await db.transaction(async (tx) => {
      await lockAllUsers(tx)
      actor = await currentActor(tx, actor)
      if (!hasRight(actor, 'manage_units')) throw forbidden('Нет права вести структуру компании')
      const [row] = await tx.select({ name: info.table.name }).from(info.table).where(eq(info.table.id, id)).for('update')
      if (!row) throw notFound()
      if (row.name === name) return
      await tx.update(info.table).set({ name }).where(eq(info.table.id, id))
      await record(tx, {
        actor: await journalActor(tx, actor.id),
        action: info.renamed,
        target: { kind: info.kind, id, name },
        before: { name: row.name },
        after: { name },
        basis: basisOf(rightBasis(actor, 'manage_units')),
      })
    })
    return await loadPlace(db, kind, id)
  } catch (error) {
    if (pgCode(error).code === '23505') throw nameTaken()
    throw error
  }
}

/**
 * Right 6: deletes a department or an office; the people in it are left without one (the foreign key sets null). The
 * number of active people the person saw in the confirmation must be the number now — otherwise 409 confirm_required
 * with the real one. The place is locked first, so someone moved in meanwhile is either counted or refused. A department
 * that grants rights goes only to someone who holds them all (its people lose them). Returns the people whose rights may
 * have changed, for their live channels.
 */
export async function deletePlace(db: Db, actor: ServiceActor, kind: PlaceKind, id: string, confirmPeople: number): Promise<string[]> {
  const info = KINDS[kind]
  if (!isUuid(id)) throw notFound()
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const [row] = await tx.select().from(info.table).where(eq(info.table.id, id)).for('update')
    if (!hasRight(me, 'manage_units')) throw forbidden('Нет права вести структуру компании')
    if (!row) throw notFound()
    const members = await tx.select({ id: users.id, disabledAt: users.disabledAt }).from(users).where(eq(info.column, id))
    const active = members.filter((member) => member.disabledAt === null)
    const disabled = members.length - active.length
    if (active.length !== confirmPeople) {
      throw apiError(409, 'confirm_required', {
        message: `Число сотрудников изменилось: сейчас их ${active.length}. Подтвердите удаление ещё раз`,
        details: { people: active.length },
      })
    }
    if (kind === 'unit') {
      // Taking away the rights a department grants is taking them from its people: only rights the deleting person holds.
      const mine = new Set(rightsOf(me))
      const granted = grantedBy((row as { adminRights: unknown }).adminRights)
      if (granted.some((right) => !mine.has(right))) throw forbidden('Отдел выдаёт права, которых нет у вас: удалить его нельзя')
      // And not while one of its people, who would lose them, holds rights the actor lacks.
      await assertNoStrongerMembers(tx, me, id, parseRightsMap((row as { adminRights: unknown }).adminRights), granted)
    }
    const [audience] = kind === 'unit'
      ? await tx.select({ id: taskAudienceUnits.taskId }).from(taskAudienceUnits).where(eq(taskAudienceUnits.unitId, id)).limit(1)
      : await tx.select({ id: taskAudienceOffices.taskId }).from(taskAudienceOffices).where(eq(taskAudienceOffices.officeId, id)).limit(1)
    if (audience) throw apiError(409, 'conflict', { message: 'Это место входит в аудиторию задачи. Сначала измените аудиторию.' })

    const scopeKey = kind === 'unit' ? 'unitIds' : 'officeIds'
    const scopeIds = sql`(${users.taskVisibilityScope} -> ${scopeKey}::text)`
    const referencesPlace = sql`${scopeIds} ? ${row.id}::text`
    if (!hasRight(me, 'see_all_tasks')) {
      const [holder] = await tx.select({ id: users.id }).from(users).where(referencesPlace).limit(1)
      if (holder) throw forbidden('Это место входит в выборочный доступ к задачам. Для удаления нужно право видеть все задачи.')
    }
    const scopes = await tx.update(users).set({
      taskVisibilityScope: sql`jsonb_set(${users.taskVisibilityScope}, ARRAY[${scopeKey}]::text[], ${scopeIds} - ${row.id}::text)`,
    }).where(referencesPlace).returning({ id: users.id, disabledAt: users.disabledAt })
    await tx.delete(info.table).where(eq(info.table.id, id))
    // The disabled people who lose the place are in the entry as well (decision 10).
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: info.deleted,
      target: { kind: info.kind, id, name: row.name },
      before: { name: row.name },
      after: {
        people: active.length,
        ...(disabled > 0 ? { disabledPeople: disabled } : {}),
        ...(scopes.length > 0 ? { taskVisibilityScopesUpdated: scopes.length } : {}),
      },
      basis: basisOf(rightBasis(me, 'manage_units')),
    })
    return [...new Set([...active, ...scopes.filter((holder) => holder.disabledAt === null)].map(({ id }) => id))]
  })
}

/**
 * Right 10: replaces the rights of a department. Only rights the actor holds change, in either direction. Returns the
 * department and its active people (their live channels take the new rights now).
 */
export async function setUnitRights(
  db: Db,
  actor: ServiceActor,
  unitId: string,
  rights: readonly AdminRight[],
): Promise<{ place: PlaceDto; affected: string[] }> {
  if (!isUuid(unitId)) throw notFound()
  const affected = await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const [unit] = await tx.select().from(units).where(eq(units.id, unitId)).for('update')
    if (!unit) throw notFound()
    const old = new Set(grantedBy(unit.adminRights))
    const next = new Set(rights)
    const changed = ADMIN_RIGHT_KEYS.filter((right) => old.has(right) !== next.has(right))
    const refused = checkUnitRightsChange(me, changed)
    if (refused) throw forbidden(RIGHTS_CHANGE_MESSAGES[refused])
    // The rights of a department are the rights of its people: not for changing while one of them is out of the actor's reach.
    await assertNoStrongerMembers(tx, me, unitId, parseRightsMap(unit.adminRights), changed)

    const members = await tx.select({ id: users.id }).from(users).where(and(eq(users.unitId, unitId), isNull(users.disabledAt)))
    if (changed.length === 0) return []
    const granted = ADMIN_RIGHT_KEYS.filter((right) => next.has(right))
    await tx.update(units).set({ adminRights: Object.fromEntries(granted.map((right) => [right, true])) }).where(eq(units.id, unitId))
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'unit_rights_changed',
      target: { kind: 'unit', id: unitId, name: unit.name },
      before: { rights: ADMIN_RIGHT_KEYS.filter((right) => old.has(right)) },
      after: { rights: granted },
      basis: basisOf(rightBasis(me, 'grant_rights')),
    })
    return members.map((member) => member.id)
  })
  return { place: await loadPlace(db, 'unit', unitId), affected }
}

/**
 * Right 6: «Заполнить пустые офисы по руководителям». One pass: everyone active with no office takes their manager's
 * office as it was when the button was pressed — so one level of the tree is filled per press. A manager with no office
 * gives nothing; whoever has an office keeps it.
 */
export async function fillOfficesFromManagers(db: Db, actor: ServiceActor): Promise<FillOfficesResultDto> {
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    actor = await currentActor(tx, actor)
    if (!hasRight(actor, 'manage_units')) throw forbidden('Нет права вести структуру компании')
    const rows = await tx
      .select({
        id: users.id,
        role: users.role,
        managerId: users.managerId,
        officeId: users.officeId,
        disabledAt: users.disabledAt,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(users)
    const org = buildOrg(rows.map((row) => ({ id: row.id, role: row.role, managerId: row.managerId, disabled: row.disabledAt !== null })))
    const officeOf = new Map(rows.map((row) => [row.id, row.officeId]))

    const result: FillOfficesResultDto = { filled: 0, skippedNoManagerOffice: 0, alreadySet: 0 }
    const fill = new Map<string, string[]>()
    const who: { id: string; name: string; officeId: string }[] = []
    for (const row of rows) {
      if (row.disabledAt !== null) continue
      if (row.officeId !== null) {
        result.alreadySet += 1
        continue
      }
      const managerId = org.managerOf(row.id)
      const officeId = managerId === null ? null : (officeOf.get(managerId) ?? null)
      if (officeId === null) {
        result.skippedNoManagerOffice += 1
        continue
      }
      result.filled += 1
      fill.set(officeId, [...(fill.get(officeId) ?? []), row.id])
      who.push({ id: row.id, name: `${row.firstName} ${row.lastName}`, officeId })
    }
    for (const [officeId, ids] of fill) await tx.update(users).set({ officeId }).where(inArray(users.id, ids))

    // A press that filled nothing changed nothing: no entry. The entry says who got which office, by name.
    if (result.filled > 0) {
      const officeNames = new Map((await tx.select({ id: offices.id, name: offices.name }).from(offices)).map((office) => [office.id, office.name]))
      const people = who
        .map(({ name, officeId }) => ({ name, officeName: officeNames.get(officeId) ?? '' }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
      await record(tx, {
        actor: await journalActor(tx, actor.id),
        action: 'offices_filled',
        target: { kind: 'system', id: null, name: 'Офисы' },
        after: { ...result, people },
        basis: basisOf(rightBasis(actor, 'manage_units')),
      })
    }
    return result
  })
}

// ---------- the journal ----------

/** GET /admin/journal: newest first, `before` pages by id, the filters narrow by who, whom and what. */
export async function loadJournal(conn: Conn, query: JournalQuery): Promise<JournalPageDto> {
  const filters: SQL[] = []
  if (query.before !== undefined) filters.push(lt(adminJournal.id, query.before))
  if (query.actorId !== undefined) filters.push(eq(adminJournal.actorId, query.actorId))
  if (query.targetId !== undefined) filters.push(eq(adminJournal.targetId, query.targetId))
  if (query.action !== undefined) filters.push(eq(adminJournal.action, query.action))
  // One more than asked says whether there is a next page.
  const rows = await conn
    .select()
    .from(adminJournal)
    .where(and(...filters))
    .orderBy(desc(adminJournal.id))
    .limit(query.limit + 1)
  const page = rows.slice(0, query.limit)
  const items: JournalEntryDto[] = page.map((row) => ({
    id: row.id,
    at: row.at.toISOString(),
    actor: { id: row.actorId, name: row.actorName },
    via: row.via,
    action: row.action as JournalAction,
    target: { kind: row.targetKind as JournalTargetKind, id: row.targetId, name: row.targetName },
    before: row.before,
    after: row.after,
    basis: row.basis,
  }))
  return { items, nextBefore: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null }
}
