import { responsibleIdsOf, canSeeThroughParticipation, isDirector, type Actor, type NotificationKind, type Org, type Task, type TaskEvent } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import { taskEvents, tasks, users } from '../../db/schema'
import { composeText, describeEvent, type EventLine } from '../notifications/format'
import { recipientsFor } from '../notifications/recipients'
import { insertNotifications, type NotificationDraft } from '../notifications/service'
import { loadOrg } from '../org/org'
import { contextFrom, loadFamily, loadTasks, type Conn } from './repository'
import { tasksByIds } from './archive'
import { toEventDto } from './mapping'
import { eventForObserver, relatedTaskIds } from './observer-projection'
import { loadActors } from '../rights/actor'
import { recordMcpExecution } from '../../mcp/execution'
import { recordTaskAttention } from './attention'
import { cancelInvalidTaskReminders } from '../task-reminders/lifecycle'

/**
 * History-only events for changes the shared TaskEvent list has no name for.
 * task_updated (responsible, priority) and coexecutors_changed (added) also notify.
 */
export type LocalTaskEvent =
  | 'task_updated'
  | 'coexecutors_changed'
  | 'checklist_item_added'
  | 'checklist_item_updated'
  | 'checklist_item_removed'
  /** Completing a task ticks its open checklist items; the payload has the count. */
  | 'checklist_items_done'
  | 'attachment_added'
  | 'attachment_removed'
  | 'hot_requested'
  | 'hot_request_decided'
  | 'hot_request_cancelled'

export type EventType = TaskEvent | LocalTaskEvent

/** Events nobody is notified about: no need to load the task for them. */
// task_pinged is silent here: TaskService.ping notifies the responsible directly.
const SILENT = new Set<EventType>(['task_pinged', 'checklist_item_added', 'checklist_item_updated',
  'checklist_item_removed', 'checklist_items_done', 'attachment_added', 'attachment_removed',
  // The hot-request flow writes its own notifications (hot_request, hot_decision).
  'hot_requested',
  'hot_request_decided',
  'hot_request_cancelled',
])

interface Pending {
  userId: string
  kind: NotificationKind
  task: Task
  type: EventType
  eventId: string
  lines: EventLine[]
}

/**
 * Writes task_events inside the caller's transaction and collects the notifications they cause.
 * One change may record several events (a new hot task); each person still gets one notification per task,
 * written by flush() at the end of the transaction. `actor` is null for system events (overdue).
 */
export class EventLog {
  /** The company tree, loaded once per transaction: who the owner is and who the directors are. */
  private org: Promise<Org> | undefined
  private people: Promise<Map<string, string>> | undefined
  private readonly loaded = new Map<string, Task>()
  private readonly pending = new Map<string, Pending>()
  /** Users who got a new notification; hand to Notifier.afterCommit once committed. */
  readonly notified = new Set<string>()
  /** Publish a content-free personal invalidation only after the enclosing transaction commits. */
  readonly attentionChanged = new Set<string>()
  readonly remindersChanged = new Set<string>()
  private readonly changedTasks = new Set<string>()

  constructor(
    private readonly tx: Conn,
    private readonly actor: Actor | null,
  ) {}

  /**
   * Call after the change is written: recipients are worked out from the task as it is now.
   * An action through an AI assistant carries `via` («Claude», «ChatGPT») in every event it writes.
   */
  async record(task: { id: string; title: string }, type: EventType, payload: Record<string, unknown> = {}): Promise<string> {
    this.changedTasks.add(task.id)
    await recordMcpExecution(this.tx, [task.id])
    if (['task_created', 'task_submitted', 'task_completed', 'task_returned', 'task_overdue'].includes(type)) {
      payload = { ...payload, responsibleIds: responsibleIdsOf(await this.task(task.id)) }
    }
    const stored = this.actor?.via ? { ...payload, via: this.actor.via } : payload
    const [event] = await this.tx
      .insert(taskEvents)
      // clock_timestamp, not now(): several events of one transaction keep their order.
      .values({ taskId: task.id, actorId: this.actor?.id ?? null, type, payload: stored, at: sql`clock_timestamp()` })
      .returning()
    // Self completion has both audit events but only its completion notifies or creates attention.
    if (type === 'task_submitted' && payload.reviewRequired === false) return event!.id
    // File operations retain their existing history-only flow; their callers do not flush notifications.
    if (type === 'attachment_added' || type === 'attachment_removed') return event!.id
    const current = await this.task(task.id)
    for (const id of await recordTaskAttention(this.tx, event!, current)) this.attentionChanged.add(id)
    // ChatService retains its own chat/mention notification flow. The event is only an immutable history reference.
    if (type === 'task_commented') return event!.id
    if (SILENT.has(type) && current.observerIds.length === 0) return event!.id
    this.org ??= loadOrg(this.tx)
    const org = await this.org
    const recipients = recipientsFor({
      type,
      payload,
      task: current,
      actor: this.actor,
      ownerId: org.ownerId,
      concernsDirector: isDirector(org, current.authorId) || responsibleIdsOf(current).some(id => isDirector(org, id)),
    }).filter(({ userId }) => !SILENT.has(type) || current.observerIds.includes(userId))
    if (recipients.length === 0) return event!.id
    const names = await this.names()
    const name = (id: unknown) => (typeof id === 'string' ? names.get(id) : undefined) ?? 'сотрудник'
    const dto = toEventDto(event!)
    const relatedIds = relatedTaskIds(dto)
    const observing = recipients.filter(({ userId }) => current.observerIds.includes(userId)).map(({ userId }) => userId)
    const viewers = relatedIds.length > 0 && observing.length > 0 ? await loadActors(this.tx, observing) : new Map<string, Actor>()
    const family = viewers.size > 0 ? await loadFamily(this.tx, current.id) : []
    const ctx = contextFrom(current, new Map(family.map((task) => [task.id, task])), family.filter((task) => task.parentId === current.id), org)
    for (const { userId, kind } of recipients) {
      const viewer = viewers.get(userId)
      const visibleRelated = viewer && !canSeeThroughParticipation(viewer, current, ctx)
        ? new Set([current.id, ...(await tasksByIds(this.tx, viewer, org, relatedIds)).map((task) => task.id)]) : null
      const line = describeEvent({ type, payload: visibleRelated ? eventForObserver(dto, visibleRelated).payload : payload, task: current, recipientId: userId, name })
      // One notification per person and task: a log that spans several tasks (the overdue pass) must not mix them.
      const key = `${userId}|${current.id}`
      const earlier = this.pending.get(key)
      if (earlier) earlier.lines.push(line)
      else this.pending.set(key, { userId, kind, task: current, type, eventId: event!.id, lines: [line] })
    }
    return event!.id
  }

  /** Writes the collected notifications; call once, last thing in the transaction. */
  async flush(): Promise<void> {
    for (const userId of await cancelInvalidTaskReminders(this.tx, [...this.changedTasks])) this.remindersChanged.add(userId)
    if (this.pending.size === 0) return
    const actorName = this.actor ? (await this.names()).get(this.actor.id) ?? null : null
    const drafts: NotificationDraft[] = [...this.pending.values()].map((p) => ({
      userId: p.userId,
      kind: p.kind,
      taskId: p.task.id,
      ...composeText(p.lines, p.task.title, actorName),
      dedupeKey: `${p.kind}:${p.eventId}`,
      meta: { event: p.type, eventId: p.eventId, actorId: this.actor?.id ?? null },
    }))
    this.pending.clear()
    for (const userId of await insertNotifications(this.tx, drafts)) this.notified.add(userId)
  }

  private async task(id: string): Promise<Task> {
    let task = this.loaded.get(id)
    if (!task) {
      ;[task] = await loadTasks(this.tx, eq(tasks.id, id))
      this.loaded.set(id, task!)
    }
    return task!
  }

  /** «Имя Фамилия» by user id; there are about ten users. */
  private names(): Promise<Map<string, string>> {
    this.people ??= this.tx
      .select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .then((rows) => new Map(rows.map((row) => [row.id, `${row.firstName} ${row.lastName}`])))
    return this.people
  }
}
