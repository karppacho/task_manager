import { isOverdue } from './dates'
import { responsibleIdsOf, type Task } from './types'

export interface BusyCount {
  open: number
  overdue: number
}

/**
 * Open tasks per responsible and how many of them are overdue (the board's rule): «кто чем занят» in MCP and the
 * pulse. Coexecutors are not counted; done tasks and declined ones are left out.
 */
export function busyCounts(
  tasks: readonly Pick<Task, 'responsibleId' | 'responsibleIds' | 'status' | 'declinedAt' | 'dueDate' | 'dueTime'>[],
  now: Date,
): Map<string, BusyCount> {
  const counts = new Map<string, BusyCount>()
  for (const task of tasks) {
    // A declined task has no owner for now: it waits for its author.
    if (task.status === 'done' || task.status === 'review' || task.declinedAt !== null) continue
    const overdue = isOverdue(task, now)
    for (const id of responsibleIdsOf(task)) {
      const entry = counts.get(id) ?? { open: 0, overdue: 0 }
      entry.open += 1
      if (overdue) entry.overdue += 1
      counts.set(id, entry)
    }
  }
  return counts
}
