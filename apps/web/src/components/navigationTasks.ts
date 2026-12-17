import { responsibleIdsOf } from '@task-manager/shared/model'
import type { Task, UserDto } from '@task-manager/shared/model'
export type TaskCategory = 'from_owner' | 'from_colleagues' | 'common'
export const TASK_CATEGORIES: { id: TaskCategory; label: string }[] = [
  { id: 'from_owner', label: 'От собственника' }, { id: 'from_colleagues', label: 'От коллег' }, { id: 'common', label: 'Совместные' },
]
export function taskCategory(task: Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds'>, users: ReadonlyMap<string, UserDto>): TaskCategory {
  if (new Set([...responsibleIdsOf(task), ...(task.coexecutorIds ?? [])]).size > 1) return 'common'
  return users.get(task.authorId)?.role === 'owner' ? 'from_owner' : 'from_colleagues'
}
export function inTaskScope(task: Pick<Task, 'authorId' | 'responsibleId'>, viewerId: string, scope: 'my' | 'tasks'): boolean {
  return scope !== 'my' || (task.authorId === viewerId && task.responsibleId === viewerId)
}
export function inDuePeriod(dueDate: string | null | undefined, from: string, to: string): boolean {
  if (!from && !to) return true
  if (!dueDate) return false
  const date = dueDate.slice(0, 10)
  return (!from || date >= from) && (!to || date <= to)
}
