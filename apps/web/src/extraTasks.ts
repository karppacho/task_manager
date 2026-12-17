import { useCallback, useState } from 'react'
import type { Task, TasksResponse } from '@task-manager/shared/model'
import { ApiRequestError } from './api/http'
import { taskWasRemoved } from './personalData'

/**
 * Tasks the list has not got («Долг» 16: the list keeps open tasks and those done within 30 days): an old one opened by a link or a
 * notification, the pages of the archive. Kept apart from the workspace, so a full reload of the list does not drop them; the
 * lookup (buildLookup) finds them like any other.
 */
export type ExtraTasks = ReadonlyMap<string, Task>

/** `current` with these tasks added or replaced; the same map when there are none. */
export function mergeTasks(current: ExtraTasks, tasks: readonly Task[]): ExtraTasks {
  if (tasks.length === 0) return current
  const next = new Map(current)
  for (const task of tasks) if (!taskWasRemoved(task.id)) next.set(task.id, task)
  return next
}

/** `current` without these tasks; the same map when none of them is there. */
export function dropTasks(current: ExtraTasks, ids: Iterable<string>): ExtraTasks {
  const gone = [...ids].filter((id) => current.has(id))
  if (gone.length === 0) return current
  const next = new Map(current)
  for (const id of gone) next.delete(id)
  return next
}

/**
 * The task by id: from what the screen knows, or loaded with its family (POST /api/tasks/by-ids) and kept with the extra tasks.
 * Null when the server does not give it — deleted, or not visible to this person: «Задача недоступна».
 */
export async function ensureTask(
  id: string,
  known: (id: string) => Task | undefined,
  load: (ids: string[]) => Promise<TasksResponse>,
  keep: (tasks: Task[]) => void,
): Promise<Task | null> {
  if (taskWasRemoved(id)) return null
  const found = known(id)
  if (found) return found
  const { tasks } = await load([id])
  const task = tasks.find((t) => t.id === id && !taskWasRemoved(t.id))
  if (!task) return null
  keep(tasks)
  return task
}

/** The extra tasks of the screen, with the ways to change them; `update` for a change that depends on what is kept at that moment (a live event). */
export function useExtraTasks(): {
  extra: ExtraTasks
  keep: (tasks: readonly Task[]) => void
  drop: (ids: Iterable<string>) => void
  update: (change: (current: ExtraTasks) => ExtraTasks) => void
} {
  const [extra, setExtra] = useState<ExtraTasks>(() => new Map())
  const keep = useCallback((tasks: readonly Task[]) => setExtra((current) => mergeTasks(current, tasks)), [])
  const drop = useCallback((ids: Iterable<string>) => setExtra((current) => dropTasks(current, ids)), [])
  return { extra, keep, drop, update: setExtra }
}

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** How opening a task by its id (a link, a notification, the address) went. */
export type OpenResult = 'found' | 'missing' | 'failed'

/**
 * Opens the task `id` through `ensure` and says how it went: found (the card can show it), missing («Задача недоступна»: not an id,
 * no such task, or not one this person sees — the server answers the same for both), or failed (the question did not get through).
 */
export async function openResult(id: string, ensure: (id: string) => Promise<Task | null>): Promise<OpenResult> {
  // Not an id (a hand-edited address): nothing to ask, the server would only refuse the question.
  if (!TASK_ID.test(id)) return 'missing'
  try {
    return (await ensure(id)) ? 'found' : 'missing'
  } catch (error) {
    return error instanceof ApiRequestError && error.status === 404 ? 'missing' : 'failed'
  }
}
