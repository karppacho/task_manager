import { employeeTaskCategory, employeeTaskExecutorIds, employeeTaskState, TASKS_BY_IDS_MAX, type EmployeeTaskCategory, type EmployeeTasksReadResponse, type Task, type TasksResponse } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import { contentGeneration, contentReady, taskWasRemoved } from '../personalData'
import { isCurrentSession, sessionRevision } from '../pwa/session'
import type { Lookup } from '../workspace'

export interface EmployeeTaskRows {
  groups: Record<EmployeeTaskCategory, Task[]>
  /** Authorized family context for rendering parent/subtask titles. */
  context: Task[]
  /** Sent once to the app's existing extraTasks owner, never to another cache. */
  fetched: Task[]
  unavailable: string[]
}

/** Hydrate the selected employee's model23 IDs, including old done tasks and subtasks, in bounded batches. */
export async function loadEmployeeTaskRows(
  model: EmployeeTasksReadResponse,
  employeeId: string,
  known: ReadonlyMap<string, Task>,
  load: (ids: string[]) => Promise<TasksResponse>,
  current: () => boolean = () => true,
): Promise<EmployeeTaskRows> {
  const generation = contentGeneration(), session = sessionRevision()
  const check = () => {
    if (!current()) throw new DOMException('Запрос отменён.', 'AbortError')
    if (!isCurrentSession(session)) throw new ApiRequestError(401, { error: 'unauthorized' })
    if (generation !== contentGeneration()) throw new ApiRequestError(409, { error: 'conflict' })
  }
  const groups: EmployeeTaskRows['groups'] = { assigned: [], selfAssigned: [], common: [] }
  const employee = model.employees.find(row => row.employeeId === employeeId)
  if (!employee) return { groups, context: [], fetched: [], unavailable: [] }
  const categories = new Map<string, EmployeeTaskCategory>()
  for (const category of ['assigned', 'selfAssigned', 'common'] as const) {
    for (const id of employee.taskIds[category]) if (!categories.has(id)) categories.set(id, category)
  }
  const matches = (task: Task, category: EmployeeTaskCategory) => !taskWasRemoved(task.id)
    && employeeTaskState(task) === model.state && employeeTaskCategory(task) === category && employeeTaskExecutorIds(task).includes(employeeId)
  const missing = [...categories].filter(([id, category]) => !taskWasRemoved(id) && (!known.has(id) || !matches(known.get(id)!, category))).map(([id]) => id)
  const missingIds = new Set(missing)
  const fetched = new Map<string, Task>()
  await contentReady()
  check()
  for (let index = 0; index < missing.length; index += TASKS_BY_IDS_MAX) {
    check()
    const answer = await load(missing.slice(index, index + TASKS_BY_IDS_MAX))
    check()
    for (const task of answer.tasks) if (!taskWasRemoved(task.id)) fetched.set(task.id, task)
  }
  const context = new Map([...known].filter(([id]) => !taskWasRemoved(id) && !missingIds.has(id)))
  for (const [id, task] of fetched) context.set(id, task)
  const unavailable: string[] = []
  for (const [id, category] of categories) {
    // A requested but denied ID must never fall back to a stale workspace copy.
    const task = missingIds.has(id) ? fetched.get(id) : context.get(id)
    if (task && matches(task, category)) groups[category].push(task)
    else unavailable.push(id)
  }
  check()
  return { groups, context: [...context.values()], fetched: [...fetched.values()], unavailable }
}

/** Read-only view context; the app retains ownership of hydrated tasks through keepTasks. */
export function employeeRowsLookup(lookup: Lookup, context: readonly Task[]): Lookup {
  // `context` is the complete sanitized snapshot. Merging the old lookup would restore explicitly denied IDs.
  const tasks = new Map(context.map(task => [task.id, task]))
  const subtasksByParent = new Map<string, Task[]>()
  for (const task of tasks.values()) if (task.parentId) subtasksByParent.set(task.parentId, [...(subtasksByParent.get(task.parentId) ?? []), task])
  return { ...lookup, tasks, subtasksByParent }
}

/** Search only narrows the already authorized category; no visibility/category calculations live here. */
export function searchEmployeeTaskRows(tasks: readonly Task[], query: string): Task[] {
  const words = query.toLocaleLowerCase('ru').replace(/ё/g, 'е').trim().split(/\s+/).filter(Boolean)
  return tasks.filter(task => words.every(word => `${task.title} ${task.description}`.toLocaleLowerCase('ru').replace(/ё/g, 'е').includes(word)))
}
