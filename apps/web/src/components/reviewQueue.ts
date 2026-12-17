import { buildEmployeeTasksModel, type Actor, type Task } from '@task-manager/shared/model'
import { canViewerSee, findUser, fullName, type Lookup } from '../workspace'

export interface ReviewQueueItem {
  task: Task
  /** null for a root; neutral text when its parent is absent from the authorized workspace. */
  parentLabel: string | null
}

/** One personal ID set for the menu, list chip and queue. Never use the root-only board's visible set. */
export function personalReviewQueue(tasks: readonly Task[], viewer: Actor, lookup: Lookup, demo = false): ReviewQueueItem[] {
  const available = demo ? tasks.filter(task => canViewerSee(viewer, task, lookup)) : tasks
  const byId = new Map<string, Task>()
  for (const task of available) if (!byId.has(task.id)) byId.set(task.id, task)
  const { reviewTaskIds } = buildEmployeeTasksModel(available, [], viewer.id).personal
  return reviewTaskIds.map(id => {
    const task = byId.get(id)!
    const parent = task.parentId === null ? undefined : byId.get(task.parentId)
    return { task, parentLabel: task.parentId === null ? null : parent ? `Подзадача · ${parent.title}` : 'Подзадача' }
  })
}

/** Search only this queue, never another employee's result or an unauthorized parent title. */
export function searchReviewQueue(queue: readonly ReviewQueueItem[], query: string, lookup: Lookup): ReviewQueueItem[] {
  const words = query.trim().toLocaleLowerCase('ru').split(/\s+/u).filter(Boolean)
  return queue.filter(({ task, parentLabel }) => {
    const text = [task.title, task.resultComment ?? '', fullName(findUser(lookup, task.responsibleId)), parentLabel ?? ''].join(' ').toLocaleLowerCase('ru')
    return words.every(word => text.includes(word))
  })
}
