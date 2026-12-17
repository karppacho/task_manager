import { responsibleIdsOf, ownerNotice, TASK_EVENTS, type Actor, type NotificationKind, type Task, type TaskEvent } from '@task-manager/shared/model'

export interface Recipient {
  userId: string
  kind: NotificationKind
}

export interface RecipientInput {
  /** A task event, including the history-only ones (task_updated, coexecutors_changed). */
  type: string
  payload: Record<string, unknown>
  /** The task as it is after the change. */
  task: Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds'> & Partial<Pick<Task, 'observerIds'>>
  /** null for system events (overdue, reminders). */
  actor: Actor | null
  ownerId: string | null
  /** The author or the responsible is a director (the owner's direct report): only then the owner hears. */
  concernsDirector: boolean
}

const isTaskEvent = (type: string): type is TaskEvent => (TASK_EVENTS as readonly string[]).includes(type)

/** A `{ from, to }` change from task_updated's payload. */
function change(payload: Record<string, unknown>, key: string): { from: unknown; to: unknown } | undefined {
  const changes = payload.changes as Record<string, { from: unknown; to: unknown }> | undefined
  return changes?.[key]
}

/**
 * Who hears about a task event and as what. The author of the action never hears about it; each
 * person gets one notification per event, and a personal kind beats the owner's oversight kinds.
 */
export function recipientsFor({ type, payload, task, actor, ownerId, concernsDirector }: RecipientInput): Recipient[] {
  const personal: Recipient[] = []
  const add = (userId: unknown, kind: NotificationKind) => {
    if (typeof userId === 'string') personal.push({ userId, kind })
  }

  const allAssigned = (kind: NotificationKind) => responsibleIdsOf(task).forEach(id => add(id, kind))

  switch (type) {
    case 'task_submitted':
      add(task.authorId, 'review')
      break
    case 'task_returned':
      allAssigned('review')
      break
    case 'task_started':
      add(task.authorId, 'started')
      break
    case 'task_created':
      allAssigned('assigned')
      for (const id of task.coexecutorIds) add(id, 'assigned')
      break
    case 'coexecutors_changed':
      for (const id of (payload.added as string[] | undefined) ?? []) add(id, 'assigned')
      break
    case 'task_updated': {
      const responsible = change(payload, 'responsibleId')
      const team = change(payload, 'responsibleIds')
      if (team && Array.isArray(team.from) && Array.isArray(team.to)) {
        const before = new Set(team.from), after = new Set(team.to)
        for (const id of after) if (!before.has(id)) add(id, 'assigned')
        for (const id of before) if (!after.has(id)) add(id, 'changed')
      } else if (responsible) {
        add(responsible.to, 'assigned')
        add(responsible.from, 'changed')
      } else if (change(payload, 'priority')) {
        allAssigned('changed')
      }
      break
    }
    case 'due_changed':
      // An approved request is answered by due_change_decided instead.
      if (payload.requestId === undefined) allAssigned('changed')
      break
    case 'hot_set':
      allAssigned('changed')
      break
    case 'task_completed':
      if (payload.submissionEventId) {
        add(task.authorId, 'review')
        allAssigned('review')
        break
      }
    case 'task_cancelled':
      add(task.authorId, 'closed')
      // A subtask closed together with its parent: its assignee did not do it and should hear.
      if (payload.byParent !== undefined) allAssigned('closed')
      break
    case 'task_reopened':
      allAssigned('closed')
      break
    case 'task_declined':
      add(task.authorId, 'declined')
      break
    case 'due_change_requested':
      add(task.authorId, 'due_request')
      break
    case 'due_change_decided':
      add(payload.requestedBy, 'due_decision')
      break
    case 'due_reminder':
      allAssigned('reminder')
      break
    case 'task_overdue':
      allAssigned('overdue')
      break
  }

  // Observers hear new activity only. Existing personal roles keep their original notification kind.
  const resultEvent = type === 'task_submitted' || type === 'task_returned' || (type === 'task_completed' && !!payload.submissionEventId)
  if (type !== 'task_pinged') for (const id of task.observerIds ?? []) add(id, resultEvent ? 'review' : type === 'task_started' ? 'started' : 'changed')

  const result: Recipient[] = []
  const seen = new Set<string>()
  for (const recipient of personal) {
    if (recipient.userId === actor?.id || seen.has(recipient.userId)) continue
    seen.add(recipient.userId)
    result.push(recipient)
  }

  const notice = isTaskEvent(type) ? ownerNotice(type, actor, concernsDirector) : null
  if (notice && ownerId && ownerId !== actor?.id && !seen.has(ownerId)) {
    result.push({ userId: ownerId, kind: notice === 'immediate' ? 'owner_alert' : 'owner_activity' })
  }
  return result
}
