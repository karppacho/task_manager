import { z } from 'zod'

/** Organization labels only: none of these scopes grants access or changes the management tree. */
export const EMPLOYEE_DIVISION_SCOPES = ['unspecified', 'selected', 'all'] as const
export const DEPARTMENT_DIVISION_SCOPES = ['all', 'selected'] as const
export const TASK_DIVISION_SCOPES = ['unspecified', 'company', 'division'] as const
export type EmployeeDivisionScope = (typeof EMPLOYEE_DIVISION_SCOPES)[number]
export type DepartmentDivisionScope = (typeof DEPARTMENT_DIVISION_SCOPES)[number]
export type TaskDivisionScope = (typeof TASK_DIVISION_SCOPES)[number]

/** Display spelling; the matching SQL index uses NFKC, whitespace folding and lower case too. */
export const normalizeDivisionName = (name: string): string => name.normalize('NFKC').trim().replace(/\s+/gu, ' ')
export const divisionNameKey = (name: string): string => normalizeDivisionName(name).toLowerCase()
export const normalizeDivisionIds = (ids: readonly string[]): string[] => [...new Set(ids.map((id) => id.toLowerCase()))].sort()

export const DivisionName = z.string()
  .refine((name) => !/[\u0000-\u001f\u007f]/u.test(name), 'В названии есть недопустимые символы')
  .transform(normalizeDivisionName)
  .pipe(z.string().min(1, 'Укажите название').max(80, 'Название — не длиннее 80 символов'))
  .refine((name) => name.replace(/[\s\u00ad\u200b-\u200f\u2060\ufeff]/gu, '').length > 0, 'Укажите название')

const DivisionId = z.uuid().transform((id) => id.toLowerCase())
const DivisionIds = z.array(DivisionId)
  .refine((ids) => new Set(ids).size === ids.length, 'Подразделения не должны повторяться')
const SelectedDivisionIds = DivisionIds.min(1, 'Выберите хотя бы одно подразделение')
const NoDivisionIds = z.array(DivisionId).length(0, 'Явный список используется только в режиме «Выбранные»')

/** Flat optional fields for legacy write requests; when supplied membership is a complete replacement. */
export const employeeDivisionFields = {
  divisionScope: z.enum(EMPLOYEE_DIVISION_SCOPES).optional(),
  divisionIds: DivisionIds.optional(),
}
export const taskDivisionFields = {
  divisionScope: z.enum(TASK_DIVISION_SCOPES).optional(),
  divisionId: DivisionId.nullable().optional(),
}
/** Creation has no previous context. Updates validate the merged final pair on the server. */
export function validNewTaskDivisionFields(value: { divisionScope?: TaskDivisionScope; divisionId?: string | null }): boolean {
  return TaskDivision.safeParse({ divisionScope: value.divisionScope ?? 'unspecified', divisionId: value.divisionId ?? null }).success
}
export function validEmployeeDivisionFields(value: { divisionScope?: EmployeeDivisionScope; divisionIds?: string[] }): boolean {
  return value.divisionScope === undefined && value.divisionIds === undefined || EmployeeDivisions.safeParse(value).success
}

export const EmployeeDivisions = z.discriminatedUnion('divisionScope', [
  z.object({ divisionScope: z.literal('unspecified'), divisionIds: NoDivisionIds }),
  z.object({ divisionScope: z.literal('all'), divisionIds: NoDivisionIds }),
  z.object({ divisionScope: z.literal('selected'), divisionIds: SelectedDivisionIds }),
])
export type EmployeeDivisions = z.infer<typeof EmployeeDivisions>
export const DepartmentDivisions = z.discriminatedUnion('divisionScope', [
  z.object({ divisionScope: z.literal('all'), divisionIds: NoDivisionIds }),
  z.object({ divisionScope: z.literal('selected'), divisionIds: SelectedDivisionIds }),
])
export type DepartmentDivisions = z.infer<typeof DepartmentDivisions>
export const TaskDivision = z.discriminatedUnion('divisionScope', [
  z.object({ divisionScope: z.literal('unspecified'), divisionId: z.null() }),
  z.object({ divisionScope: z.literal('company'), divisionId: z.null() }),
  z.object({ divisionScope: z.literal('division'), divisionId: DivisionId }),
])
export type TaskDivision = z.infer<typeof TaskDivision>

/** Complete replacements; later write workflows apply them atomically with the corresponding links. */
export const SetEmployeeDivisionsInput = EmployeeDivisions
export const SetDepartmentDivisionsInput = DepartmentDivisions
export const SetTaskDivisionInput = TaskDivision
export type SetEmployeeDivisionsInput = EmployeeDivisions
export type SetDepartmentDivisionsInput = DepartmentDivisions
export type SetTaskDivisionInput = TaskDivision
export const DivisionInput = z.object({ name: DivisionName, officeIds: DivisionIds.default([]) })
export const UpdateDivisionInput = z.object({ name: DivisionName.optional(), officeIds: DivisionIds.optional() })
  .refine((value) => value.name !== undefined || value.officeIds !== undefined, 'Укажите изменение подразделения')
export const OfficeStructureInput = z.object({ address: z.string().trim().max(300).nullable(), divisionIds: DivisionIds })
export const DepartmentHeadInput = z.object({ headUserId: z.uuid().nullable() })
export type DivisionInput = z.infer<typeof DivisionInput>
export type UpdateDivisionInput = z.infer<typeof UpdateDivisionInput>
export type OfficeStructureInput = z.infer<typeof OfficeStructureInput>
export type DepartmentHeadInput = z.infer<typeof DepartmentHeadInput>

const uniqueIds = <T>(rows: T[], id: (row: T) => string) => new Set(rows.map(id)).size === rows.length
export const HeadAssignmentsInput = z.object({
  assignments: z.array(z.object({ unitId: DivisionId, headUserId: DivisionId.nullable() })).min(1).max(100)
    .refine((rows) => uniqueIds(rows, (row) => row.unitId), 'Отделы не должны повторяться'),
  /** Omitted: propose minimal branch moves. Present: use exactly the explicit plan. */
  transfers: z.array(z.object({ userId: DivisionId, managerId: DivisionId })).max(1000)
    .refine((rows) => uniqueIds(rows, (row) => row.userId), 'Сотрудники не должны повторяться').optional(),
})
export type HeadAssignmentsInput = z.infer<typeof HeadAssignmentsInput>
export const ConfirmHeadsInput = z.object({ plan: HeadAssignmentsInput, previewToken: z.string().min(1).max(1000) })
export const ConfirmDepartmentDivisionsInput = z.object({ placement: DepartmentDivisions, previewToken: z.string().min(1).max(1000) })

export interface DivisionDependenciesDto { userIds: string[]; unitIds: string[]; officeIds: string[]; taskCount: number }
/** task_updated.payload.changes.divisionContext keeps display names at the time of the change. */
export interface TaskDivisionHistoryValue { divisionScope: TaskDivisionScope; divisionId: string | null; label: string }
export interface StructurePersonImpactDto {
  userId: string; unitId: string | null; managerBefore: string | null; managerAfter: string | null
  ancestorsBefore: string[]; ancestorsAfter: string[]; levelBefore: number; levelAfter: number
  directorBefore: boolean; directorAfter: boolean; otherUnit: boolean
  gainedReportIds: string[]; lostReportIds: string[]; canAssignBefore: boolean; canAssignAfter: boolean
}
export interface HeadsPreviewDto {
  previewToken: string; assignments: HeadAssignmentsInput['assignments']
  transfers: NonNullable<HeadAssignmentsInput['transfers']>; people: StructurePersonImpactDto[]
}
export interface DepartmentDivisionsPreviewDto {
  previewToken: string; unitId: string; placement: DepartmentDivisions
  discrepancies: { userId: string; reason: 'unspecified' | 'all' | 'outside'; outsideDivisionIds: string[] }[]
}

export interface DivisionDto {
  id: string
  name: string
  sort: number
  archivedAt: string | null
  officeIds: string[]
}
export interface DepartmentDto {
  id: string
  name: string
  divisionScope: DepartmentDivisionScope
  divisionIds: string[]
  headUserId: string | null
}
export interface OfficeDto {
  id: string
  name: string
  address: string | null
  divisionIds: string[]
}

type Scope = { divisionScope: EmployeeDivisionScope; divisionIds: readonly string[] }
/** null means the unfiltered company overview, which also contains unassigned people. */
export function belongsToDivision(person: Scope, divisionId: string | null): boolean {
  return divisionId === null || person.divisionScope === 'all' ||
    (person.divisionScope === 'selected' && person.divisionIds.includes(divisionId))
}
export function departmentCoversDivision(department: Pick<DepartmentDto, 'divisionScope' | 'divisionIds'>, divisionId: string | null): boolean {
  return divisionId === null || department.divisionScope === 'all' || department.divisionIds.includes(divisionId)
}
export function matchesDepartmentDivision(department: Pick<DepartmentDto, 'divisionScope' | 'divisionIds'>, person: Scope, divisionId: string | null): boolean {
  return departmentCoversDivision(department, divisionId) && belongsToDivision(person, divisionId)
}
/** Task context is independent from the responsible person's current memberships. */
export function taskMatchesDivision(task: { divisionScope: TaskDivisionScope; divisionId: string | null }, divisionId: string | null, includeCompany = false, scope?: 'company' | 'unspecified' | null): boolean {
  if (scope) return task.divisionScope === scope
  return divisionId === null || (task.divisionScope === 'division' && task.divisionId === divisionId) ||
    (includeCompany && task.divisionScope === 'company')
}
