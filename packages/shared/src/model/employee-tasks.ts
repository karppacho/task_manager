import { responsibleIdsOf } from './types'
import { isOverdue } from './dates'
import type { Task } from './types'

export const EMPLOYEE_TASK_STATES = ['active', 'review', 'done', 'cancelled'] as const
export type EmployeeTaskState = (typeof EMPLOYEE_TASK_STATES)[number]
export type EmployeeTaskCategory = 'common' | 'selfAssigned' | 'assigned'

export interface EmployeeTaskSummary {
  active: number
  review: number
  done: number
  cancelled: number
  /** Only active execution tasks can be overdue. */
  overdue: number
}

/** Mutually exclusive execution categories, for the requested state only. */
export interface EmployeeTaskIds {
  common: string[]
  selfAssigned: string[]
  assigned: string[]
}

export interface EmployeeTaskGroup {
  /** Full visible history, independent of the requested state and workspace's done window. */
  summary: EmployeeTaskSummary
  taskIds: EmployeeTaskIds
}

export interface EmployeeTasksModel {
  state: EmployeeTaskState
  employees: (EmployeeTaskGroup & { employeeId: string })[]
  /** Unique union of execution tasks of the requested employees; never a sum of employee counters. */
  team: EmployeeTaskGroup
  /** Global viewer counters, independent of the employee slice and requested state. */
  personal: { activeTaskIds: string[]; reviewTaskIds: string[] }
}

/** Observation and authorship alone never make someone an executor. */
export function employeeTaskExecutorIds(task: Pick<Task, 'responsibleId' | 'responsibleIds' | 'coexecutorIds'>): string[] {
  return [...new Set([...responsibleIdsOf(task), ...task.coexecutorIds])]
}

export function employeeTaskCategory(task: Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds'>): EmployeeTaskCategory {
  if (employeeTaskExecutorIds(task).length >= 2) return 'common'
  return task.authorId === task.responsibleId ? 'selfAssigned' : 'assigned'
}

export function employeeTaskState(task: Pick<Task, 'status' | 'cancelled'>): EmployeeTaskState {
  if (task.status === 'done') return task.cancelled ? 'cancelled' : 'done'
  return task.status === 'review' ? 'review' : 'active'
}

const emptyGroup = (): EmployeeTaskGroup => ({
  summary: { active: 0, review: 0, done: 0, cancelled: 0, overdue: 0 },
  taskIds: { common: [], selfAssigned: [], assigned: [] },
})

/**
 * Pure aggregation over tasks already projected through the viewer's complete visibility policy.
 * The caller must supply full parent/children context BEFORE filtering; employee/tree slices are
 * not a visibility context. Task IDs and employee IDs are unique throughout each result group.
 * IDs must use the same canonical spelling as the supplied tasks (lowercase for persisted UUIDs).
 */
export function buildEmployeeTasksModel(
  visibleTasks: readonly Task[],
  employeeIds: readonly string[],
  viewerId: string,
  state: EmployeeTaskState = 'active',
  now: Date = new Date(),
): EmployeeTasksModel {
  const employees = [...new Set(employeeIds)].map((employeeId) => ({ employeeId, ...emptyGroup() }))
  const groups = new Map(employees.map((row) => [row.employeeId, row]))
  const team = emptyGroup()
  const personal: EmployeeTasksModel['personal'] = { activeTaskIds: [], reviewTaskIds: [] }
  const seen = new Set<string>()
  for (const task of visibleTasks) {
    if (seen.has(task.id)) continue
    seen.add(task.id)
    const executors = employeeTaskExecutorIds(task)
    const taskState = employeeTaskState(task)
    if (taskState === 'active' && (task.authorId === viewerId || executors.includes(viewerId))) personal.activeTaskIds.push(task.id)
    if (taskState === 'review' && task.authorId === viewerId) personal.reviewTaskIds.push(task.id)
    const selected = executors.flatMap((id) => {
      const group = groups.get(id)
      return group ? [group] : []
    })
    if (selected.length === 0) continue
    const category = employeeTaskCategory(task)
    const overdue = taskState === 'active' && isOverdue(task, now)
    for (const group of [...selected, team]) {
      group.summary[taskState]++
      if (overdue) group.summary.overdue++
      if (taskState === state) group.taskIds[category].push(task.id)
    }
  }
  return { state, employees, team, personal }
}
