import { belongsToDivision, departmentCoversDivision, type Task, type UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'

/** Context ancestors are retained for orientation only; rights always use lookup.org in full. */
export function divisionTree(people: UserDto[], divisionId: string | null) {
  const users = new Map(people.map(person => [person.id, person]))
  const matched = new Set(people.filter(person => belongsToDivision(person, divisionId)).map(person => person.id))
  const visible = new Set(matched)
  const counts = new Map<string, number>()
  for (const id of matched) {
    const seen = new Set([id])
    let manager = users.get(id)?.managerId
    while (manager && !seen.has(manager)) {
      seen.add(manager); visible.add(manager); counts.set(manager, (counts.get(manager) ?? 0) + 1)
      manager = users.get(manager)?.managerId
    }
  }
  return { people: people.filter(person => visible.has(person.id)), matched, counts }
}

export function divisionPlacePeople(people: UserDto[], lookup: Pick<Lookup, 'units'>, divisionId: string | null): UserDto[] {
  return people.filter(person => belongsToDivision(person, divisionId) && (!person.unitId || !lookup.units.has(person.unitId) || departmentCoversDivision(lookup.units.get(person.unitId)!, divisionId)))
}

export function matchesDivisionFilters(task: Task, lookup: Pick<Lookup, 'users'>, employee: string | null, division: string | null, company: boolean): boolean {
  const person = lookup.users.get(task.responsibleId)
  return (!employee || Boolean(person && belongsToDivision(person, employee))) && (!division || task.divisionScope === 'division' && task.divisionId === division || company && task.divisionScope === 'company')
}
