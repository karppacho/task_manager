import type { TaskEventDto } from '@task-manager/shared/model'

/** Only structured references written by the task service; user IDs and free text are untouched. */
export function relatedTaskIds(event: TaskEventDto): string[] {
  const { payload, type } = event
  if (type === 'task_completed' || type === 'task_cancelled') {
    const parent = payload.byParent as { id?: unknown } | undefined
    return typeof parent?.id === 'string' ? [parent.id] : []
  }
  if (type === 'hot_requested' || type === 'hot_request_decided') {
    return [payload.taskId, payload.holderTaskId].filter((id): id is string => typeof id === 'string')
  }
  if (type === 'task_updated' && typeof payload.replacedForTaskId === 'string') return [payload.replacedForTaskId]
  return []
}

/** Redacts a confirmed hidden task reference together with the title paired with that reference. */
export function eventForObserver(event: TaskEventDto, visibleTaskIds: ReadonlySet<string>): TaskEventDto {
  const { type } = event
  const payload = { ...event.payload }
  if (type === 'task_completed' || type === 'task_cancelled') {
    const parent = payload.byParent as { id?: unknown } | undefined
    if (typeof parent?.id === 'string' && !visibleTaskIds.has(parent.id)) delete payload.byParent
  }
  if (type === 'hot_requested' || type === 'hot_request_decided') {
    if (typeof payload.taskId === 'string' && !visibleTaskIds.has(payload.taskId)) {
      delete payload.taskId
      delete payload.askingTitle
    }
    if (typeof payload.holderTaskId === 'string' && !visibleTaskIds.has(payload.holderTaskId)) {
      delete payload.holderTaskId
      delete payload.holderTitle
    }
  }
  if (type === 'task_updated' && (typeof payload.replacedForTaskId !== 'string' || !visibleTaskIds.has(payload.replacedForTaskId))) {
    // Old events may retain only the title; without a reference its visibility cannot be confirmed.
    delete payload.replacedForTaskId
    delete payload.replacedForTitle
  }
  return { ...event, payload }
}
