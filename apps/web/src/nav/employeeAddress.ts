import { employeeTarget, type EmployeeTarget } from '../people/employeeNavigation'

export const parseEmployeeTab = (raw: string) => raw === 'tasks' || raw === 'profile' ? raw : null
export const parseEmployeeState = (raw: string) => ['active', 'review', 'done', 'cancelled'].includes(raw) ? raw as EmployeeTarget['state'] : null
export const parseEmployeeCategory = (raw: string) => ['assigned', 'selfAssigned', 'common'].includes(raw) ? raw as NonNullable<EmployeeTarget['category']> : null

export interface EmployeeFrame {
  taskId: string | null
  employee: EmployeeTarget | null
  query: string
  scroll: number
}

/** A refreshed task over an employee keeps that employee as its first return target. */
export function initialEmployeeFrames(current: EmployeeFrame): EmployeeFrame[] {
  const base: EmployeeFrame = { taskId: null, employee: null, query: '', scroll: 0 }
  if (!current.taskId && !current.employee) return []
  return current.taskId && current.employee
    ? [base, { ...current, taskId: null, scroll: 0 }]
    : [base]
}

export function employeeAddress(target: EmployeeTarget | null, query = ''): Record<string, string | null> {
  return {
    employee: target?.employeeId ?? null,
    employeeTab: target?.tab === 'profile' ? 'profile' : null,
    employeeState: target && target.state !== 'active' ? target.state : null,
    employeeCategory: target?.category ?? null,
    employeeQ: target && query ? query : null,
  }
}

export function readEmployeeAddress(params: URLSearchParams): EmployeeTarget | null {
  const id = params.get('employee')
  return id ? employeeTarget(id, {
    tab: parseEmployeeTab(params.get('employeeTab') ?? '') ?? 'tasks',
    state: parseEmployeeState(params.get('employeeState') ?? '') ?? 'active',
    category: parseEmployeeCategory(params.get('employeeCategory') ?? ''),
  }) : null
}
