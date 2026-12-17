import type { AdminRight } from './rights'
import type { TaskDivisionScope } from './company-structure'
import type { TaskVisibilityScope } from './task-visibility'

export type Role = 'owner' | 'member'

export interface Actor {
  id: string
  role: Role
  /** «Администратор»: every admin right (rights.ts); the owner is one too. */
  isAdmin: boolean
  /**
   * The admin rights in effect (rights.ts), filled by the server for every request. Fixtures without them have none
   * beyond what `isAdmin` and the owner's role give: a missing list is no rights.
   */
  rights?: readonly AdminRight[]
  taskVisibilityScope?: TaskVisibilityScope
  /** Set when the action comes through an AI assistant (MCP): its name, «Claude» or «ChatGPT». Lands in the history. */
  via?: string
}

/** Stored statuses and server transition targets. */
export const TASK_STATUSES = ['new', 'in_progress', 'review', 'done'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
/** All stored statuses can be filtered. The board controls visibility of completed tasks separately. */
export const ENABLED_TASK_STATUSES = TASK_STATUSES

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  // The responsible has to take it into work or decline it.
  new: 'Ожидает принятия',
  in_progress: 'В работе',
  review: 'На проверке',
  done: 'Завершена',
}

export const PRIORITIES = ['low', 'medium', 'high', 'hot'] as const
export type Priority = (typeof PRIORITIES)[number]

export const DEFAULT_PRIORITY: Priority = 'medium'

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'Низкий',
  medium: 'Средний',
  high: 'Высокий',
  hot: 'Горит',
}

export interface Counter {
  done: number
  total: number
}

export interface Task {
  id: string
  /** Set for subtasks; subtasks are one level deep only. */
  parentId: string | null
  title: string
  description: string
  authorId: string
  responsibleId: string
  /** Calculated using the real author before attribution for the viewer. */
  reviewRequired?: boolean
  viewerActions?: import('./policy').AllowedActions
  responsibleIds?: string[]
  visibility?: 'legacy' | 'private' | 'open'
  audienceUnitIds?: string[]
  audienceOfficeIds?: string[]
  /** Business context, independent from the responsible's memberships. */
  divisionScope: TaskDivisionScope
  divisionId: string | null
  coexecutorIds: string[]
  /** Separate from executors; membership and rights are enabled by a later package. */
  observerIds: string[]
  status: TaskStatus
  priority: Priority
  /** Moscow date, YYYY-MM-DD. */
  dueDate: string
  /** Moscow time, HH:mm; null when only the day matters. */
  dueTime: string | null
  startDate: string | null
  requiresDocument: boolean
  requireResultComment: boolean
  /** Last submitted result; older submissions remain in task_events. */
  resultComment: string | null
  /** ISO timestamp of the last submission; completedAt remains the time of completion/acceptance. */
  lastSubmittedAt: string | null
  /** Only meaningful with status 'done': closed as unnecessary. */
  cancelled: boolean
  /** ISO timestamp. */
  createdAt: string
  /** ISO timestamp of the last change of the task row (not of its chat, checklist or coexecutors). */
  updatedAt: string
  completedAt: string | null
  /** When the responsible first opened it (ISO); reset when the responsible changes. */
  seenAt: string | null
  /** When it was taken into work (ISO); the clock for completion speed. */
  startedAt: string | null
  /** The responsible declined it (only while status is 'new'); the author decides what next. */
  declinedAt: string | null
  declineComment: string | null
  attachmentCount: number
  checklist: Counter
  subtasks: Counter
  commentCount: number
}

/** Older responses contain only the primary responsible. */
export function responsibleIdsOf(task: Pick<Task, 'responsibleId' | 'responsibleIds'>): string[] {
  return [...new Set([task.responsibleId, ...(task.responsibleIds ?? [])])]
}

export const TASK_EVENTS = [
  'task_created',
  'task_started',
  // Immutable task-discussion reference; message text and files stay in their original storage.
  'task_commented',
  'task_completed',
  'task_cancelled',
  'task_reopened',
  // Reserved history contracts; these events are not emitted until the review workflow is enabled.
  'task_submitted',
  'task_returned',
  'observers_changed',
  'due_changed',
  'due_change_requested',
  'due_change_decided',
  'due_reminder',
  'hot_set',
  'task_overdue',
  'task_declined',
  // «Напомнить»: the responsible is notified directly (kind 'ping'), not through the usual recipients.
  'task_pinged',
  // History only: written by the server, never notify anyone.
  'task_updated',
  'coexecutors_changed',
  'checklist_item_added',
  'checklist_item_updated',
  'checklist_item_removed',
] as const
export type TaskEvent = (typeof TASK_EVENTS)[number]
