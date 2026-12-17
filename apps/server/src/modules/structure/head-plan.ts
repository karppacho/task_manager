import { buildOrg, canAssign, canMoveUnder, effectiveRights, isDirector, outranks, parseRightsMap, parseTaskVisibilityScope, type HeadAssignmentsInput,
  type Actor, type HeadsPreviewDto, type Org } from '@task-manager/shared/model'
import { apiError } from '../../http/errors'
import type { StructureSource } from './preview'

type Person = StructureSource['people'][number]
const tree = (people: Person[]) => buildOrg(people.map((person) => ({ ...person, disabled: person.disabledAt !== null })))
const invalid = (message: string, details?: Record<string, unknown>) => apiError(409, 'head_plan_conflict', { message, details })
function ancestors(org: Org, id: string): string[] {
  const result: string[] = []
  for (let next = org.managerOf(id); next !== null; next = org.managerOf(next)) result.push(next)
  return result
}

/** A plan changes only necessary branch roots. Explicit plans never acquire hidden additional moves. */
export function planHeads(source: StructureSource, actor: Actor, input: HeadAssignmentsInput): Omit<HeadsPreviewDto, 'previewToken'> {
  const before = tree(source.people)
  const people = source.people.map((person) => ({ ...person }))
  const departments = source.departments.map((unit) => ({ ...unit }))
  const byId = new Map(people.map((person) => [person.id, person]))
  const assignments = [...input.assignments].sort((a, b) => a.unitId.localeCompare(b.unitId))
  for (const assignment of assignments) {
    const unit = departments.find((row) => row.id === assignment.unitId)
    if (!unit) throw apiError(404, 'not_found')
    if (assignment.headUserId !== null && !before.isActive(assignment.headUserId)) throw invalid('Глава не найден или отключён')
    // Head metadata belongs to the department. It does not grant access or edit the person's placement.
    unit.headUserId = assignment.headUserId
  }

  const transfers: NonNullable<HeadAssignmentsInput['transfers']> = []
  const move = (userId: string, managerId: string) => {
    const current = tree(people)
    const person = byId.get(userId)
    if (!person || person.disabledAt !== null || !current.isActive(managerId)) throw invalid('Участник перевода не найден или отключён')
    if (person.managerId === managerId) return
    if (person.role === 'owner' || current.wouldCycle(userId, managerId)) throw invalid('Перевод создаёт цикл или меняет подчинение собственника')
    // Check both source and simulated tree: an earlier move cannot manufacture authority over a later one.
    if (!canMoveUnder(before, actor, userId, managerId) || !canMoveUnder(current, actor, userId, managerId)) {
      throw apiError(403, 'forbidden', { message: 'Для каждого перевода нужны кадровые полномочия; право вести отделы не даёт чужую ветку' })
    }
    for (const id of current.subtreeOf(userId)) {
      const affected = byId.get(id)!
      const unit = source.departments.find((row) => row.id === affected.unitId)
      const rights = effectiveRights({ role: affected.role, isAdmin: affected.isAdmin, personal: parseRightsMap(affected.adminRights), unit: parseRightsMap(unit?.adminRights) })
      const taskVisibilityScope = parseTaskVisibilityScope(affected.taskVisibilityScope) ?? undefined
      if (outranks({ ...affected, rights, taskVisibilityScope }, actor)) {
        throw apiError(403, 'forbidden', { message: 'В перемещаемой ветке есть сотрудник с более сильными правами' })
      }
    }
    person.managerId = managerId
    transfers.push({ userId, managerId })
  }
  if (input.transfers !== undefined) {
    for (const transfer of input.transfers) move(transfer.userId, transfer.managerId)
  } else {
    const heads = [...new Set(assignments.map((assignment) => assignment.headUserId).filter((id): id is string => id !== null))].sort()
    for (const headUserId of heads) {
      const current = tree(people)
      const assignedUnits = new Set(assignments.filter((assignment) => assignment.headUserId === headUserId).map((assignment) => assignment.unitId))
      const missing = people.filter((person) => assignedUnits.has(person.unitId ?? '') && person.disabledAt === null && person.id !== headUserId && !current.isBelow(person.id, headUserId))
      // Preserve internal manager links; mixed-department descendants are included in the impact below.
      const roots = missing.filter((person) => !missing.some((other) => other.id !== person.id && current.isBelow(person.id, other.id)))
      for (const person of roots.sort((a, b) => a.id.localeCompare(b.id))) move(person.id, headUserId)
    }
  }
  const after = tree(people)
  for (const unit of departments) {
    if (unit.headUserId === null) continue
    const missing = people.filter((person) => person.disabledAt === null && person.unitId === unit.id && person.id !== unit.headUserId && !after.isBelow(person.id, unit.headUserId!))
    if (missing.length) throw invalid('План нарушает руководство сотрудниками отдела: уточните переводы', { unitId: unit.id, userIds: missing.map((person) => person.id) })
  }
  const changedUnits = new Set(assignments.map((assignment) => assignment.unitId))
  const involved = new Set(people.filter((person) => changedUnits.has(person.unitId ?? '')).map((person) => person.id))
  for (const assignment of assignments) if (assignment.headUserId) involved.add(assignment.headUserId)
  const difference = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].filter((id) => !b.has(id)).sort()
  const impacts = people.filter((person) => involved.has(person.id) || JSON.stringify(ancestors(before, person.id)) !== JSON.stringify(ancestors(after, person.id)) ||
    difference(before.subtreeOf(person.id), after.subtreeOf(person.id)).length > 0 || difference(after.subtreeOf(person.id), before.subtreeOf(person.id)).length > 0)
    .map((person) => ({ userId: person.id, unitId: person.unitId, managerBefore: before.managerOf(person.id), managerAfter: after.managerOf(person.id),
      ancestorsBefore: ancestors(before, person.id), ancestorsAfter: ancestors(after, person.id), levelBefore: before.levelOf(person.id), levelAfter: after.levelOf(person.id),
      directorBefore: isDirector(before, person.id), directorAfter: isDirector(after, person.id),
      gainedReportIds: difference(after.subtreeOf(person.id), before.subtreeOf(person.id)), lostReportIds: difference(before.subtreeOf(person.id), after.subtreeOf(person.id)),
      canAssignBefore: canAssign(actor, person.id, before), canAssignAfter: canAssign(actor, person.id, after),
      otherUnit: !changedUnits.has(person.unitId ?? '') }))
  return { assignments, transfers, people: impacts }
}
