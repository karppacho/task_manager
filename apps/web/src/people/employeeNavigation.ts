import type { EmployeeTaskCategory, EmployeeTaskState } from '@task-manager/shared/model'

/** Owned by A's existing navigation stack. B never writes URLs or history entries. */
export interface EmployeeTarget {
  employeeId: string
  tab: 'tasks' | 'profile'
  state: EmployeeTaskState
  category: EmployeeTaskCategory | null
}

export function employeeTarget(employeeId: string, selection: Partial<Omit<EmployeeTarget, 'employeeId'>> = {}): EmployeeTarget {
  return { employeeId, tab: 'tasks', state: 'active', category: null, ...selection }
}

export const EMPLOYEE_CATEGORIES: { id: EmployeeTaskCategory; label: string }[] = [
  { id: 'assigned', label: 'Поставлены ему' },
  { id: 'selfAssigned', label: 'Поставил себе' },
  { id: 'common', label: 'Общие' },
]
export const EMPLOYEE_STATES: { id: EmployeeTaskState; label: string }[] = [
  { id: 'active', label: 'Активные' },
  { id: 'review', label: 'На проверке' },
  { id: 'done', label: 'Завершённые' },
  { id: 'cancelled', label: 'Отменённые' },
]
