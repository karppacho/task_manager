import type { NotificationDto, TaskDetailsDto } from '@task-manager/shared/model'

/** A legacy or coalesced body is not an action reference. Never fall back to a task's newer pending request. */
export function exactDueRequest(item: Pick<NotificationDto, 'kind' | 'taskId' | 'dueRequestId'>, details: TaskDetailsDto) {
  const pending = details.pendingDueRequest
  return item.kind === 'due_request' && item.taskId === details.task.id && item.dueRequestId && pending?.id === item.dueRequestId && pending.taskId === item.taskId && pending.state === 'pending' ? pending : null
}

export function dueDecisionAllowed(details: TaskDetailsDto, approve: boolean): boolean {
  return details.task.status !== 'done' && details.task.status !== 'review' && details.allowedActions.decideDueRequest && (!approve || details.allowedActions.changeDue)
}
