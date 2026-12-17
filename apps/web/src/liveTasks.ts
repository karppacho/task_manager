import type { Task, WorkspaceDto, WsEvent } from '@task-manager/shared/model'
import { dropTasks, mergeTasks, type ExtraTasks } from './extraTasks'
import { removeTasks, upsertTasks } from './workspace'

/**
 * What the list of tasks does with a live event («Долг» 16). A task that someone changed comes in the event itself and is put in its
 * place, one task, no reload; the list is loaded again only when the event cannot say what changed.
 */
export type ListChange =
  /** The task as it is now (task.changed with the task). */
  | { kind: 'put'; task: Task }
  /** The person no longer sees it (task.removed). */
  | { kind: 'remove'; taskId: string }
  /** A message came into the chat of the task, or was deleted: the counter on the card moves (message.created, message.deleted). */
  | { kind: 'comments'; taskId: string; by: 1 | -1 }
  /** Who sees which task has changed, or the event carries no task (an old server): load the list again. */
  | { kind: 'reload' }

/** What the event means for the list; null when it is not the list's business. */
export function listChangeOf(event: WsEvent): ListChange | null {
  switch (event.type) {
    case 'task.changed':
      return event.task ? { kind: 'put', task: event.task } : { kind: 'reload' }
    case 'task.removed':
      return { kind: 'remove', taskId: event.taskId }
    case 'tasks.resync':
    case 'data.changed':
    // Someone joined, moved or was disabled: the tree and who sees what follow.
    case 'directory.changed':
      return { kind: 'reload' }
    case 'message.created':
    case 'message.deleted':
      if (event.message.kind === 'top_five') return { kind: 'reload' }
      // The general chat and the group chats have no card.
      return event.message.taskId === null ? null : { kind: 'comments', taskId: event.message.taskId, by: event.type === 'message.created' ? 1 : -1 }
    default:
      return null
  }
}

const sameTask = (a: Task, b: Task) => a === b || JSON.stringify(a) === JSON.stringify(b)

/** The event is older than the task already held: they came out of order (two changes announced at once), or the list was read after it. */
const olderThan = (incoming: Task, held: Task) => Date.parse(incoming.updatedAt) < Date.parse(held.updatedAt)

/**
 * Whether the list holds a task like this: open, done within the window (`doneSince`, set when the server cut the list), or a subtask
 * of a task it holds — the window keeps all the subtasks of a kept task. Anything else is an old done task that comes from the archive.
 */
function belongsToList(workspace: WorkspaceDto, task: Task): boolean {
  if (task.status !== 'done' || workspace.doneSince === undefined) return true
  if (task.completedAt !== null && Date.parse(task.completedAt) >= Date.parse(workspace.doneSince)) return true
  return task.parentId !== null && workspace.tasks.some((held) => held.id === task.parentId)
}

/**
 * Whether adding `task` would leave its family out of the list: the list has not got it yet and it has subtasks (an old parent back in
 * work — its subtasks come only from the server), or it is a subtask whose parent the list has not got (an old subtask back in work). An
 * event carries one task, and the list keeps families whole: such an event is a cue to load the list again (independent review R2).
 */
export function arrivesWithoutFamily(workspace: WorkspaceDto, task: Task): boolean {
  if (workspace.tasks.some((held) => held.id === task.id) || !belongsToList(workspace, task)) return false
  if (task.subtasks.total > 0) return true
  return task.parentId !== null && !workspace.tasks.some((held) => held.id === task.parentId)
}

/** The list with `task` in its place: replaced when held, added when it belongs to the list. The same object when nothing changes. */
export function putTask(workspace: WorkspaceDto, task: Task): WorkspaceDto {
  const held = workspace.tasks.find((t) => t.id === task.id)
  if (held) return olderThan(task, held) || sameTask(held, task) ? workspace : upsertTasks(workspace, [task])
  return belongsToList(workspace, task) ? upsertTasks(workspace, [task]) : workspace
}

const withComments = (task: Task, by: 1 | -1): Task => ({ ...task, commentCount: Math.max(0, task.commentCount + by) })

/** The list after a change to its own tasks (`reload` is not one: it is the caller's to load). */
export function changeList(workspace: WorkspaceDto, change: ListChange): WorkspaceDto {
  switch (change.kind) {
    case 'put':
      return putTask(workspace, change.task)
    case 'remove':
      return removeTasks(workspace, [change.taskId])
    case 'comments': {
      const held = workspace.tasks.find((t) => t.id === change.taskId)
      return held ? upsertTasks(workspace, [withComments(held, change.by)]) : workspace
    }
    case 'reload':
      return workspace
  }
}

/** The tasks outside the list (extraTasks.ts) after the same change: one that is kept is brought up to date, none is added. */
export function changeExtra(extra: ExtraTasks, change: ListChange): ExtraTasks {
  switch (change.kind) {
    case 'put': {
      const held = extra.get(change.task.id)
      return held && !olderThan(change.task, held) ? mergeTasks(extra, [change.task]) : extra
    }
    case 'remove':
      return dropTasks(extra, [change.taskId])
    case 'comments': {
      const held = extra.get(change.taskId)
      return held ? mergeTasks(extra, [withComments(held, change.by)]) : extra
    }
    case 'reload':
      return extra
  }
}

/**
 * The tasks and removals that came in while the list was being loaded. What the load brings was read at some moment before it arrived,
 * and an event that came in meanwhile can be newer than that: with no reload on an event to set it right, the task would stay as it was
 * read. So the events caught are laid over the list that arrives (replay), the older of the two kept by `updatedAt`.
 */
export class MissedEvents {
  private readonly watching = new Set<ListChange[]>()

  /** Call for each event applied to the list. */
  note(change: ListChange): void {
    // A message counter cannot be told from the load that already counts the message: it is left to the next load.
    if (change.kind !== 'put' && change.kind !== 'remove') return
    for (const caught of this.watching) caught.push(change)
  }

  /** Starts catching events; `caught` is what came since, `stop` ends it (always, also when the load failed). */
  watch(): { caught: () => readonly ListChange[]; stop: () => void } {
    const caught: ListChange[] = []
    this.watching.add(caught)
    return { caught: () => caught, stop: () => void this.watching.delete(caught) }
  }
}

/** The list that has just been loaded with the events that came in while it was loading laid over it, in the order they came. */
export function replay(loaded: WorkspaceDto, caught: readonly ListChange[]): WorkspaceDto {
  return caught.reduce(changeList, loaded)
}
