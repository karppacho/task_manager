import type {
  ChecklistItemDto,
  Counter,
  DirectoryItem,
  DueRequestDto,
  Task,
  TaskEventDto,
} from '@task-manager/shared/model'
import type * as schema from '../../db/schema'

/** Per-task numbers that come from grouped queries, not from the tasks row. */
export interface TaskExtras {
  responsibleIds?: string[]
  audienceUnitIds?: string[]
  audienceOfficeIds?: string[]
  coexecutorIds: string[]
  observerIds: string[]
  subtasks: Counter
  checklist: Counter
  attachmentCount: number
  commentCount: number
}

export const EMPTY_COUNTER: Counter = { done: 0, total: 0 }

/** Postgres `time` comes back as HH:mm:ss; the model uses HH:mm. */
export const toHhmm = (value: string | null): string | null => (value === null ? null : value.slice(0, 5))

export function toTask(row: schema.Task, extras: TaskExtras): Task {
  return {
    id: row.id,
    parentId: row.parentId,
    title: row.title,
    description: row.description,
    authorId: row.authorId,
    responsibleId: row.responsibleId,
    responsibleIds: extras.responsibleIds ?? [row.responsibleId],
    visibility: row.visibility,
    audienceUnitIds: extras.audienceUnitIds ?? [],
    audienceOfficeIds: extras.audienceOfficeIds ?? [],
    divisionScope: row.divisionScope,
    divisionId: row.divisionId,
    coexecutorIds: extras.coexecutorIds,
    observerIds: extras.observerIds,
    status: row.status,
    priority: row.priority,
    dueDate: row.dueDate,
    dueTime: toHhmm(row.dueTime),
    startDate: row.startDate,
    requiresDocument: row.requiresDocument,
    requireResultComment: row.requireResultComment,
    resultComment: row.resultComment,
    lastSubmittedAt: row.lastSubmittedAt ? row.lastSubmittedAt.toISOString() : null,
    cancelled: row.cancelled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    seenAt: row.seenAt ? row.seenAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    declinedAt: row.declinedAt ? row.declinedAt.toISOString() : null,
    declineComment: row.declineComment,
    attachmentCount: extras.attachmentCount,
    checklist: extras.checklist,
    subtasks: extras.subtasks,
    commentCount: extras.commentCount,
  }
}

export const toDirectoryItem = (row: { id: string; name: string }): DirectoryItem => ({ id: row.id, name: row.name })

export const toChecklistItemDto = (row: schema.ChecklistItem): ChecklistItemDto => ({
  id: row.id,
  text: row.text,
  done: row.done,
  sort: row.sort,
})

export const toEventDto = (row: schema.TaskEvent): TaskEventDto => {
  // The rating snapshot may identify a manager outside the reader's directory.
  const { ratingManagerIds: _private, ...payload } = row.payload
  return { id: row.id, type: row.type, actorId: row.actorId, at: row.at.toISOString(), payload }
}

export const toDueRequestDto = (row: schema.DueChangeRequest): DueRequestDto => ({
  id: row.id,
  taskId: row.taskId,
  requestedBy: row.requestedBy,
  newDueDate: row.newDueDate,
  newDueTime: toHhmm(row.newDueTime),
  reason: row.reason,
  state: row.state,
  createdAt: row.createdAt.toISOString(),
})
