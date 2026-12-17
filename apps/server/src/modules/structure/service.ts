import { DepartmentDivisions, DivisionInput, HeadAssignmentsInput, OfficeStructureInput, UpdateDivisionInput, hasRight,
  type DepartmentDivisionsPreviewDto, type DivisionDependenciesDto, type HeadsPreviewDto } from '@task-manager/shared/model'
import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { divisionOffices, divisions, offices, tasks, unitDivisions, units, userDivisions } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { RequestActor } from '../../http/session'
import { currentActor, forbidden } from '../admin/guards'
import { basisOf, journalActor, record, rightBasis, type JournalWrite } from '../admin/journal'
import { lockAllUsers } from '../org/locks'
import { loadCompanyStructure } from '../org/org'
import { isUuid, type Conn } from '../tasks/repository'
import { assertDivisionRefs, assertHeadInvariant } from './guards'
import { planHeads } from './head-plan'
import { previewToken, structureSource, verifyPreview } from './preview'
import { users } from '../../db/schema'

const missing = () => apiError(404, 'not_found')
const checkId = (id: string) => { if (!isUuid(id)) throw missing() }
function pgCode(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: unknown }
  return value?.code ?? (value?.cause ? pgCode(value.cause) : undefined)
}
async function manage(conn: Conn, actor: RequestActor) {
  const fresh = await currentActor(conn, actor)
  if (!hasRight(fresh, 'manage_units')) throw forbidden('Нет права вести структуру компании')
  return fresh
}
async function journal(conn: Conn, actor: RequestActor, entry: Omit<JournalWrite, 'actor' | 'basis'>) {
  await record(conn, { ...entry, actor: await journalActor(conn, actor.id), basis: basisOf(rightBasis(actor, 'manage_units')) })
}
async function officeRefs(conn: Conn, ids: string[]) {
  if (!ids.length) return
  const found = await conn.select({ id: offices.id }).from(offices).where(inArray(offices.id, ids))
  if (found.length !== ids.length) throw apiError(400, 'validation', { message: 'Офис не найден' })
}
async function divisionRow(conn: Conn, id: string) {
  checkId(id)
  const [row] = await conn.select().from(divisions).where(eq(divisions.id, id))
  if (!row) throw missing()
  return row
}

/** Counts explicit references only. Scope=all is dynamic coverage, not an FK to every division. */
export async function divisionDependencies(conn: Conn, id: string): Promise<DivisionDependenciesDto> {
  await divisionRow(conn, id)
  const people = await conn.select({ id: userDivisions.userId }).from(userDivisions).where(eq(userDivisions.divisionId, id)).orderBy(asc(userDivisions.userId))
  const departments = await conn.select({ id: unitDivisions.unitId }).from(unitDivisions).where(eq(unitDivisions.divisionId, id)).orderBy(asc(unitDivisions.unitId))
  const places = await conn.select({ id: divisionOffices.officeId }).from(divisionOffices).where(eq(divisionOffices.divisionId, id)).orderBy(asc(divisionOffices.officeId))
  const count = await conn.select({ value: sql<number>`count(*)`.mapWith(Number) }).from(tasks).where(eq(tasks.divisionId, id))
  // A structure administrator need not see these tasks; reveal neither their titles nor ids.
  return { userIds: people.map((row) => row.id), unitIds: departments.map((row) => row.id), officeIds: places.map((row) => row.id), taskCount: count[0]!.value }
}

export async function saveDivision(db: Db, actor: RequestActor, id: string | null, value: DivisionInput | UpdateDivisionInput) {
  const input = id === null ? DivisionInput.parse(value) : UpdateDivisionInput.parse(value)
  try {
    return await db.transaction(async (tx) => {
      await lockAllUsers(tx)
      const me = await manage(tx, actor)
      const before = id === null ? null : await divisionRow(tx, id)
      const oldLinks = id === null ? [] : await tx.select({ id: divisionOffices.officeId }).from(divisionOffices).where(eq(divisionOffices.divisionId, id))
      const name = input.name ?? before?.name
      if (name === undefined) throw apiError(400, 'validation', { message: 'Укажите название подразделения' })
      const officeIds = input.officeIds ?? oldLinks.map((link) => link.id)
      await officeRefs(tx, officeIds)
      if (before?.archivedAt && officeIds.some((officeId) => !oldLinks.some((link) => link.id === officeId))) {
        throw apiError(409, 'division_archived', { message: 'Архивному подразделению нельзя назначить новый офис' })
      }
      if (id === null) {
        const [last] = await tx.select({ sort: sql<number>`coalesce(max(${divisions.sort}),0)`.mapWith(Number) }).from(divisions)
        const [row] = await tx.insert(divisions).values({ name, sort: last!.sort + 10 }).returning()
        id = row!.id
      } else await tx.update(divisions).set({ name }).where(eq(divisions.id, id))
      await tx.delete(divisionOffices).where(eq(divisionOffices.divisionId, id))
      if (officeIds.length) await tx.insert(divisionOffices).values(officeIds.map((officeId) => ({ divisionId: id!, officeId })))
      await journal(tx, me, { action: before ? 'division_updated' : 'division_created', target: { kind: 'division', id, name },
        before: before ? { name: before.name, officeIds: oldLinks.map((link) => link.id) } : null, after: { name, officeIds } })
      return (await loadCompanyStructure(tx)).divisions.find((row) => row.id === id)!
    })
  } catch (error) {
    if (pgCode(error) === '23505') throw apiError(409, 'name_taken', { message: 'Подразделение с таким названием уже существует' })
    throw error
  }
}

export async function archiveDivision(db: Db, actor: RequestActor, id: string, archived: boolean) {
  checkId(id)
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const row = await divisionRow(tx, id)
    const dependencies = await divisionDependencies(tx, id)
    if ((row.archivedAt !== null) !== archived) {
      await tx.update(divisions).set({ archivedAt: archived ? new Date() : null }).where(eq(divisions.id, id))
      await journal(tx, me, { action: 'division_archived', target: { kind: 'division', id, name: row.name }, before: { archived: row.archivedAt !== null }, after: { archived, dependencies } })
    }
    return { division: (await loadCompanyStructure(tx)).divisions.find((item) => item.id === id)!, dependencies }
  })
}
export async function deleteDivision(db: Db, actor: RequestActor, id: string): Promise<void> {
  checkId(id)
  await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const row = await divisionRow(tx, id)
    const dependencies = await divisionDependencies(tx, id)
    if (dependencies.userIds.length || dependencies.unitIds.length || dependencies.officeIds.length || dependencies.taskCount) {
      throw apiError(409, 'division_in_use', { message: 'Подразделение используется: архивируйте его или явно перенесите связи', details: { dependencies } })
    }
    await tx.delete(divisions).where(eq(divisions.id, id))
    await journal(tx, me, { action: 'division_deleted', target: { kind: 'division', id, name: row.name }, before: { name: row.name } })
  })
}

export async function saveOfficeStructure(db: Db, actor: RequestActor, id: string, value: OfficeStructureInput) {
  checkId(id)
  const input = OfficeStructureInput.parse(value)
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const [office] = await tx.select().from(offices).where(eq(offices.id, id))
    if (!office) throw missing()
    const previous = await tx.select({ id: divisionOffices.divisionId }).from(divisionOffices).where(eq(divisionOffices.officeId, id))
    await assertDivisionRefs(tx, input.divisionIds, previous.map((row) => row.id))
    await tx.update(offices).set({ address: input.address }).where(eq(offices.id, id))
    await tx.delete(divisionOffices).where(eq(divisionOffices.officeId, id))
    if (input.divisionIds.length) await tx.insert(divisionOffices).values(input.divisionIds.map((divisionId) => ({ divisionId, officeId: id })))
    await journal(tx, me, { action: 'office_structure_changed', target: { kind: 'office', id, name: office.name }, before: { address: office.address, divisionIds: previous.map((row) => row.id) }, after: input })
    return (await loadCompanyStructure(tx)).offices.find((row) => row.id === id)!
  })
}

async function scopePlan(conn: Conn, id: string, value: DepartmentDivisions) {
  const placement = DepartmentDivisions.parse(value)
  const source = await structureSource(conn)
  const unit = source.departments.find((row) => row.id === id)
  if (!unit) throw missing()
  await assertDivisionRefs(conn, placement.divisionIds, source.departmentLinks.filter((link) => link.unitId === id).map((link) => link.divisionId))
  const discrepancies: DepartmentDivisionsPreviewDto['discrepancies'] = []
  if (placement.divisionScope === 'selected') for (const person of source.people.filter((row) => row.unitId === id)) {
    const outside = source.employeeLinks.filter((link) => link.userId === person.id && !placement.divisionIds.includes(link.divisionId)).map((link) => link.divisionId)
    if (person.divisionScope !== 'selected' || outside.length) discrepancies.push({ userId: person.id, reason: person.divisionScope === 'selected' ? 'outside' : person.divisionScope, outsideDivisionIds: outside })
  }
  return { source, placement, discrepancies, unit }
}
export async function previewDepartmentDivisions(db: Db, actor: RequestActor, id: string, input: DepartmentDivisions): Promise<DepartmentDivisionsPreviewDto> {
  checkId(id)
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const plan = await scopePlan(tx, id, input)
    return { unitId: id, placement: plan.placement, discrepancies: plan.discrepancies, previewToken: previewToken(me.id, `scope:${id}`, plan.source.source, plan.placement) }
  })
}
export async function confirmDepartmentDivisions(db: Db, actor: RequestActor, id: string, input: DepartmentDivisions, token: string) {
  checkId(id)
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const plan = await scopePlan(tx, id, input)
    verifyPreview(token, me.id, `scope:${id}`, plan.source.source, plan.placement)
    const before = { divisionScope: plan.unit.divisionScope, divisionIds: plan.source.departmentLinks.filter((link) => link.unitId === id).map((link) => link.divisionId) }
    await tx.update(units).set({ divisionScope: plan.placement.divisionScope }).where(eq(units.id, id))
    await tx.delete(unitDivisions).where(eq(unitDivisions.unitId, id))
    if (plan.placement.divisionIds.length) await tx.insert(unitDivisions).values(plan.placement.divisionIds.map((divisionId) => ({ unitId: id, divisionId })))
    await journal(tx, me, { action: 'unit_divisions_changed', target: { kind: 'unit', id, name: plan.unit.name }, before, after: plan.placement })
    return (await loadCompanyStructure(tx)).units.find((row) => row.id === id)!
  })
}

export async function previewHeads(db: Db, actor: RequestActor, value: HeadAssignmentsInput): Promise<HeadsPreviewDto> {
  const input = HeadAssignmentsInput.parse(value)
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const source = await structureSource(tx)
    return { ...planHeads(source, me, input), previewToken: previewToken(me.id, 'heads', source.source, input) }
  })
}
export async function confirmHeads(db: Db, actor: RequestActor, value: HeadAssignmentsInput, token: string): Promise<void> {
  const input = HeadAssignmentsInput.parse(value)
  await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await manage(tx, actor)
    const source = await structureSource(tx)
    verifyPreview(token, me.id, 'heads', source.source, input)
    const plan = planHeads(source, me, input)
    for (const transfer of plan.transfers) {
      const previous = source.people.find((person) => person.id === transfer.userId)!
      await tx.update(users).set({ managerId: transfer.managerId }).where(eq(users.id, transfer.userId))
      await record(tx, { actor: await journalActor(tx, me.id), action: 'user_updated', target: { kind: 'user', id: previous.id, name: `${previous.firstName} ${previous.lastName}` }, before: { managerId: previous.managerId }, after: { managerId: transfer.managerId }, basis: basisOf(me.role === 'owner' ? 'owner' : hasRight(me, 'set_structure') ? 'set_structure' : 'tree') })
    }
    for (const assignment of plan.assignments) {
      const previous = source.departments.find((unit) => unit.id === assignment.unitId)!
      await tx.update(units).set({ headUserId: assignment.headUserId }).where(eq(units.id, assignment.unitId))
      await journal(tx, me, { action: 'unit_heads_changed', target: { kind: 'unit', id: previous.id, name: previous.name }, before: { headUserId: previous.headUserId }, after: { headUserId: assignment.headUserId, affectedUserIds: plan.people.map((person) => person.userId) } })
    }
    await assertHeadInvariant(tx)
  })
}
