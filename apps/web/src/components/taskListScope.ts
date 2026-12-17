import type { Actor, Task } from '@task-manager/shared/model'
import { canViewerSee, type Lookup } from '../workspace'

/**
 * Narrow already authorized task-list rows for administrators. Their personal lists follow the
 * ordinary participation/branch/observation rules, while cards and Overview retain real authority.
 * The owner and non-admin users (including delegated rights) keep their existing list behavior.
 */
export function matchesTaskListScope(viewer: Actor, task: Task, lookup: Lookup): boolean {
  if (!viewer.isAdmin || viewer.role === 'owner') return true
  return canViewerSee({
    ...viewer,
    isAdmin: false,
    rights: viewer.rights?.filter(right => right !== 'see_all_tasks'),
  }, task, lookup)
}
