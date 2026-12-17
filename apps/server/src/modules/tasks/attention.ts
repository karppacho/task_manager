import { responsibleIdsOf, type Task } from '@task-manager/shared/model'
import { taskAttention, type TaskEvent as StoredTaskEvent } from '../../db/schema'
import { liveHub } from '../chats/hub'
import { activeUserIds, type Conn } from './repository'

type Participants = Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds' | 'observerIds'>

/** Personal reasons to revisit a task, independent of delivery settings and supervisory visibility. */
export function attentionRecipients(type: string, task: Participants, actorId: string | null, payload: Record<string, unknown> = {}): string[] {
  let recipients: string[]
  switch (type) {
    case 'task_started':
    case 'task_submitted':
    case 'due_change_requested':
    case 'task_declined':
      recipients = [task.authorId, ...task.observerIds]
      break
    case 'task_completed':
      recipients = [task.authorId, ...(payload.submissionEventId ? responsibleIdsOf(task) : []), ...task.observerIds]
      break
    case 'task_returned':
      recipients = [...responsibleIdsOf(task), ...task.observerIds]
      break
    case 'task_commented':
      recipients = [task.authorId, ...responsibleIdsOf(task), ...task.coexecutorIds, ...task.observerIds]
      break
    default:
      return []
  }
  return [...new Set(recipients)].filter((id) => id !== actorId)
}

/** Called in the event/message transaction. Replaying an event cannot recreate or reset its attention. */
export async function recordTaskAttention(conn: Conn, event: Pick<StoredTaskEvent, 'id' | 'type' | 'actorId'> & Partial<Pick<StoredTaskEvent, 'payload'>>, task: Participants): Promise<string[]> {
  const requested = attentionRecipients(event.type, task, event.actorId, event.payload)
  if (requested.length === 0) return []
  const active = await activeUserIds(conn, requested)
  if (active.size === 0) return []
  const inserted = await conn.insert(taskAttention).values([...active].map((userId) => ({ userId, eventId: event.id })))
    .onConflictDoNothing().returning({ userId: taskAttention.userId })
  return inserted.map(({ userId }) => userId)
}

/** Invalidation carries no task/event IDs or content; the reader applies current access rights again. */
export function publishAttentionChanged(userIds: Iterable<string>): void {
  const ids = [...new Set(userIds)]
  if (ids.length) liveHub.publish(ids, { type: 'task.attention.changed' })
}
