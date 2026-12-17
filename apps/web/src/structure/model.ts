import type { DivisionDto, EmployeeDivisions, Task, TaskDivision, UserDto, WorkspaceDto } from '@task-manager/shared/model'

/** Only old, absent fields acquire defaults. Invalid new selections remain visible for validation. */
export function upgradeTaskDivision<T extends object>(value: T): T & TaskDivision {
  return { divisionScope: 'unspecified', divisionId: null, ...value } as T & TaskDivision
}
export function upgradeWorkspace(value: WorkspaceDto): WorkspaceDto {
  const person = (user: UserDto): UserDto => Object.assign({ divisionScope: 'unspecified' as const, divisionIds: [], headedUnitIds: [] }, user)
  // HTTP freshness headers are tied to this top-level object until MainScreen accepts the load.
  return Object.assign(value, { me: person(value.me), users: value.users.map(person), divisions: value.divisions ?? [],
    units: value.units.map(unit => Object.assign({ divisionScope: 'all' as const, divisionIds: [], headUserId: null }, unit)),
    offices: (value.offices ?? []).map(office => Object.assign({ address: null, divisionIds: [] }, office)),
    tasks: value.tasks.map(upgradeTaskDivision),
  })
}
export const membershipLabel = (value: Pick<UserDto, 'divisionScope' | 'divisionIds'>, divisions: ReadonlyMap<string, DivisionDto>): string =>
  value.divisionScope === 'all' ? 'Все подразделения' : value.divisionScope === 'selected'
    ? value.divisionIds.map(id => divisions.get(id)?.name ?? 'Недоступное подразделение').join(', ') || 'Выберите подразделения'
    : 'Не указано'
export const taskDivisionLabel = (value: Pick<Task, 'divisionScope' | 'divisionId'>, divisions: ReadonlyMap<string, DivisionDto>): string =>
  value.divisionScope === 'company' ? 'Общая задача компании' : value.divisionScope === 'division'
    ? (divisions.get(value.divisionId ?? '')?.name ?? 'Недоступное подразделение') : 'Не указано'
export const taskDivisionValue = (value: Pick<Task, 'divisionScope' | 'divisionId'>): string =>
  value.divisionScope === 'division' ? value.divisionId ?? '' : value.divisionScope
export function taskDivisionFrom(value: string): TaskDivision {
  return value === 'company' ? { divisionScope: 'company', divisionId: null } : value === 'unspecified'
    ? { divisionScope: 'unspecified', divisionId: null } : { divisionScope: 'division', divisionId: value }
}
export function membershipFrom(scope: EmployeeDivisions['divisionScope'], ids: string[]): EmployeeDivisions {
  return { divisionScope: scope, divisionIds: scope === 'selected' ? ids : [] } as EmployeeDivisions
}

/** Display only the explicitly saved address; a legacy name is never parsed to infer one. */
export function officeAddressDetail(office: { name: string; address?: string | null } | undefined): string | null {
  const address = office?.address?.trim()
  if (!address) return null
  const key = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replace(/\s+/g, ' ').trim()
  return key(office!.name).includes(key(address)) ? null : address
}
