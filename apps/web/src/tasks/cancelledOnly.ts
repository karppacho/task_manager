import type { Task } from '@task-manager/shared/model'

/** A web-only refinement of the already permitted/filtered rows, including the loaded archive. */
export function filterCancelledOnly<T extends { task: Pick<Task, 'status' | 'cancelled'> }>(rows: T[], enabled: boolean): T[] {
  return enabled ? rows.filter(({ task }) => task.status === 'done' && task.cancelled) : rows
}
