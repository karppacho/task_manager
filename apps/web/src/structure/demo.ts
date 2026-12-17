import { buildOrg, canAssign, canMoveUnder, divisionNameKey, normalizeDivisionName, type DepartmentDivisions, type DivisionDependenciesDto, type DivisionInput, type HeadAssignmentsInput, type HeadsPreviewDto, type OfficeStructureInput, type UpdateDivisionInput } from '@task-manager/shared/model'
import { changeMockWorkspace, mockWorkspace } from '../api/mock'
import { FormError } from '../api/errors'

const copy = <T>(value: T): Promise<T> => Promise.resolve(structuredClone(value))
const row = (id: string) => { const item = mockWorkspace().divisions.find(item => item.id === id); if (!item) throw new FormError('Подразделение не найдено.'); return item }
const proofs = new Map<string, { source: string; plan: string; transfers?: NonNullable<HeadAssignmentsInput['transfers']> }>()
function proof(plan: unknown, transfers?: NonNullable<HeadAssignmentsInput['transfers']>) {
  const token = crypto.randomUUID()
  proofs.set(token, { source: JSON.stringify(mockWorkspace()), plan: JSON.stringify(plan), transfers })
  return token
}
function check(plan: unknown, token: string) {
  const saved = proofs.get(token)
  if (!saved || saved.source !== JSON.stringify(mockWorkspace()) || saved.plan !== JSON.stringify(plan)) throw new FormError('Данные изменились. Получите новый предварительный просмотр.')
  proofs.delete(token)
  return saved
}
function linkOffices(id: string, officeIds: string[]) {
  row(id).officeIds = officeIds
  for (const office of mockWorkspace().offices) office.divisionIds = officeIds.includes(office.id) ? [...new Set([...office.divisionIds, id])] : office.divisionIds.filter(value => value !== id)
}
function dependencies(id: string): DivisionDependenciesDto {
  const state = mockWorkspace()
  return { userIds: state.users.filter(person => person.divisionIds.includes(id)).map(person => person.id), unitIds: state.units.filter(unit => unit.divisionIds.includes(id)).map(unit => unit.id), officeIds: state.offices.filter(office => office.divisionIds.includes(id)).map(office => office.id), taskCount: state.tasks.filter(task => task.divisionId === id).length }
}
export const demoStructureApi = {
  divisions: () => copy(mockWorkspace().divisions),
  createDivision: async (input: DivisionInput) => {
    if (mockWorkspace().divisions.some(item => divisionNameKey(item.name) === divisionNameKey(input.name))) throw new FormError('Такое название уже есть.')
    const item = { id: crypto.randomUUID(), name: normalizeDivisionName(input.name), sort: mockWorkspace().divisions.length, archivedAt: null, officeIds: [] as string[] }
    mockWorkspace().divisions.push(item); linkOffices(item.id, input.officeIds)
    return copy(item)
  },
  updateDivision: async (id: string, input: UpdateDivisionInput) => {
    const item = row(id)
    if (input.name !== undefined) {
      if (mockWorkspace().divisions.some(other => other.id !== id && divisionNameKey(other.name) === divisionNameKey(input.name!))) throw new FormError('Такое название уже есть.')
      item.name = normalizeDivisionName(input.name)
    }
    if (input.officeIds !== undefined) linkOffices(id, input.officeIds)
    return copy(item)
  },
  dependencies: (id: string) => copy(dependencies(id)),
  deleteDivision: async (id: string) => {
    if (Object.values(dependencies(id)).some(value => Array.isArray(value) ? value.length > 0 : value > 0)) throw new FormError('Подразделение используется.')
    mockWorkspace().divisions = mockWorkspace().divisions.filter(item => item.id !== id)
  },
  archiveDivision: async (id: string, archived: boolean) => {
    const item = row(id); item.archivedAt = archived ? new Date().toISOString() : null
    return copy({ division: item, dependencies: dependencies(id) })
  },
  office: async (id: string, input: OfficeStructureInput) => {
    const office = mockWorkspace().offices.find(item => item.id === id)
    if (!office) throw new FormError('Офис не найден.')
    Object.assign(office, input)
    for (const division of mockWorkspace().divisions) division.officeIds = input.divisionIds.includes(division.id) ? [...new Set([...division.officeIds, id])] : division.officeIds.filter(value => value !== id)
  },
  previewScope: async (id: string, placement: DepartmentDivisions) => {
    const discrepancies = mockWorkspace().users.filter(person => person.unitId === id).flatMap(person => {
      if (placement.divisionScope === 'all') return []
      const outsideDivisionIds = person.divisionIds.filter(value => !placement.divisionIds.includes(value))
      if (person.divisionScope === 'selected' && !outsideDivisionIds.length) return []
      return [{ userId: person.id, reason: person.divisionScope === 'selected' ? 'outside' as const : person.divisionScope, outsideDivisionIds }]
    })
    return copy({ unitId: id, placement, discrepancies, previewToken: proof({ id, placement }) })
  },
  confirmScope: async (id: string, placement: DepartmentDivisions, token: string) => {
    check({ id, placement }, token)
    const unit = mockWorkspace().units.find(item => item.id === id)
    if (unit) Object.assign(unit, placement)
  },
  previewHeads: async (plan: HeadAssignmentsInput): Promise<HeadsPreviewDto> => {
    const state = mockWorkspace()
    const people = structuredClone(state.users)
    const before = buildOrg(people)
    const transfers = plan.transfers ? structuredClone(plan.transfers) : []
    if (!plan.transfers) for (const assignment of plan.assignments) {
      if (!assignment.headUserId) continue
      const outside = people.filter(person => !person.disabled && person.unitId === assignment.unitId && person.id !== assignment.headUserId && !before.isBelow(person.id, assignment.headUserId!))
      const roots = outside.filter(person => !outside.some(other => other.id !== person.id && before.isBelow(person.id, other.id)))
      for (const person of roots) if (!transfers.some(move => move.userId === person.id)) transfers.push({ userId: person.id, managerId: assignment.headUserId })
    }
    for (const move of transfers) {
      const org = buildOrg(people)
      if (org.wouldCycle(move.userId, move.managerId) || !canMoveUnder(org, state.me, move.userId, move.managerId)) throw new FormError('Недопустимый перевод. Проверьте руководителей и полномочия.')
      const person = people.find(item => item.id === move.userId)
      if (person) person.managerId = move.managerId
    }
    const after = buildOrg(people)
    const units = state.units.map(unit => { const assignment = plan.assignments.find(item => item.unitId === unit.id); return { ...unit, headUserId: assignment ? assignment.headUserId : unit.headUserId } })
    for (const unit of units) if (unit.headUserId && people.some(person => !person.disabled && person.unitId === unit.id && person.id !== unit.headUserId && !after.isBelow(person.id, unit.headUserId!))) throw new FormError('Не все сотрудники отдела находятся в ветке главы.')
    const ancestors = (org: typeof before, id: string) => { const result: string[] = []; let next = org.managerOf(id); while (next) { result.push(next); next = org.managerOf(next) }; return result }
    const impact = people.filter(person => JSON.stringify(ancestors(before, person.id)) !== JSON.stringify(ancestors(after, person.id))).map(person => ({
      userId: person.id, unitId: person.unitId, managerBefore: before.managerOf(person.id), managerAfter: after.managerOf(person.id), ancestorsBefore: ancestors(before, person.id), ancestorsAfter: ancestors(after, person.id), levelBefore: before.levelOf(person.id), levelAfter: after.levelOf(person.id), directorBefore: before.levelOf(person.id) === 1, directorAfter: after.levelOf(person.id) === 1, otherUnit: !plan.assignments.some(item => item.unitId === person.unitId), gainedReportIds: [...after.subtreeOf(person.id)].filter(id => id !== person.id && !before.isBelow(id, person.id)), lostReportIds: [...before.subtreeOf(person.id)].filter(id => id !== person.id && !after.isBelow(id, person.id)), canAssignBefore: canAssign(state.me, person.id, before), canAssignAfter: canAssign(state.me, person.id, after),
    }))
    return copy({ assignments: plan.assignments, transfers, people: impact, previewToken: proof(plan, transfers) })
  },
  confirmHeads: async (plan: HeadAssignmentsInput, token: string) => {
    const saved = check(plan, token)
    changeMockWorkspace(state => {
      for (const move of saved.transfers ?? []) { const person = state.users.find(item => item.id === move.userId); if (person) person.managerId = move.managerId }
      for (const row of plan.assignments) { const unit = state.units.find(item => item.id === row.unitId); if (unit) unit.headUserId = row.headUserId }
      for (const person of state.users) person.headedUnitIds = state.units.filter(unit => unit.headUserId === person.id).map(unit => unit.id)
    })
  },
}
