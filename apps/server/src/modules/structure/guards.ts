import { buildOrg, TaskDivision, type EmployeeDivisions, type TaskDivision as TaskContext, type TaskDivisionScope, type TaskDivisionHistoryValue } from '@task-manager/shared/model'
import { eq, inArray } from 'drizzle-orm'
import { divisions, units, userDivisions, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { Conn } from '../tasks/repository'

/** Call under the organization lock. Retained archived references may survive unrelated edits. */
export async function assertDivisionRefs(conn: Conn, ids: readonly string[], previous: readonly string[] = []): Promise<void> {
  if (ids.length === 0) return
  const rows = await conn.select({ id: divisions.id, archivedAt: divisions.archivedAt }).from(divisions).where(inArray(divisions.id, [...ids]))
  const byId = new Map(rows.map((row) => [row.id, row]))
  if (ids.some((id) => !byId.has(id))) throw apiError(400, 'validation', { message: 'Подразделение не найдено' })
  if (ids.some((id) => byId.get(id)!.archivedAt !== null && !previous.includes(id))) {
    throw apiError(409, 'division_archived', { message: 'Архивное подразделение нельзя выбрать для нового назначения' })
  }
}

export async function setEmployeeDivisions(conn: Conn, userId: string, input: EmployeeDivisions): Promise<void> {
  const old = await conn.select({ id: userDivisions.divisionId }).from(userDivisions).where(eq(userDivisions.userId, userId))
  await assertDivisionRefs(conn, input.divisionIds, old.map((row) => row.id))
  await conn.update(users).set({ divisionScope: input.divisionScope }).where(eq(users.id, userId))
  await conn.delete(userDivisions).where(eq(userDivisions.userId, userId))
  if (input.divisionIds.length > 0) await conn.insert(userDivisions).values(input.divisionIds.map((divisionId) => ({ userId, divisionId })))
}

export async function validateTaskDivision(conn: Conn, input: { divisionScope: TaskDivisionScope; divisionId: string | null }, previous?: { divisionId: string | null }): Promise<TaskContext> {
  const checked = TaskDivision.safeParse(input)
  if (!checked.success) throw apiError(400, 'validation', { message: 'Подразделение задачи не согласовано с выбранным режимом' })
  await assertDivisionRefs(conn, checked.data.divisionId ? [checked.data.divisionId] : [], previous?.divisionId ? [previous.divisionId] : [])
  return checked.data
}

export async function taskDivisionHistoryValue(conn: Conn, context: { divisionScope: TaskDivisionScope; divisionId: string | null }): Promise<TaskDivisionHistoryValue> {
  const [row] = context.divisionId ? await conn.select({ name: divisions.name }).from(divisions).where(eq(divisions.id, context.divisionId)) : []
  return { divisionScope: context.divisionScope, divisionId: context.divisionId,
    label: context.divisionScope === 'company' ? 'Общая задача компании' : context.divisionScope === 'unspecified' ? 'Не указано' : row?.name ?? 'Подразделение недоступно' }
}

/** Metadata is descriptive; the management tree must already make it true. Never fixes people's placement. */
export async function assertHeadInvariant(conn: Conn): Promise<void> {
  const people = await conn.select({ id: users.id, role: users.role, managerId: users.managerId, disabledAt: users.disabledAt, unitId: users.unitId }).from(users)
  const departments = await conn.select({ id: units.id, headUserId: units.headUserId }).from(units)
  const org = buildOrg(people.map((person) => ({ ...person, disabled: person.disabledAt !== null })))
  for (const unit of departments) {
    if (!unit.headUserId) continue
    if (!org.has(unit.headUserId) || !org.isActive(unit.headUserId)) throw apiError(409, 'unit_head_inactive', { message: 'Сначала снимите или замените главу отдела', details: { unitId: unit.id } })
    const outside = people.filter((person) => person.disabledAt === null && person.unitId === unit.id && person.id !== unit.headUserId && !org.isBelow(person.id, unit.headUserId!))
    if (outside.length) throw apiError(409, 'unit_head_conflict', { message: 'Сотрудники отдела должны находиться в ветке его главы: сначала согласуйте перевод', details: { unitId: unit.id, userIds: outside.map((person) => person.id) } })
  }
}
