// What the web app does with each live event after «Долг» 16 — the one place to change when the web changes. Source of truth, as of 04.11:
//   components/MainScreen.tsx  useLive + liveTasks.ts listChangeOf: task.changed that carries the task and task.removed put or take away one
//                              task of the list, and message.created / message.deleted of a task chat move the counter on its card —
//                              no request at all; tasks.resync, directory.changed and a task.changed without the task (an old server)
//                              reload the list (GET /api/workspace) after 300 ms of quiet, and so does a reconnection;
//   chat/useUnread.ts          movesUnread: message.created / message.deleted, chat.read, chat.changed, and task.removed, tasks.resync,
//                              directory.changed (which task chats the person sees) reload GET /api/chats/unread after 300 ms of quiet;
//   notifications/useNotifications.ts  notifications.changed reloads GET /api/notifications/unread after 300 ms of quiet;
//   chat/useLive.ts            opens /api/ws?v=2 (LIVE_PROTOCOL), which is what makes the server write the task into task.changed.
// Not modelled: an open task card (reloads that task on its own task.changed), an open chat, the chats page — the commands play
// the always-on parts of the main screen. A reconnection is not played either: the clients do not reconnect, a lost socket is counted.
import type { Task } from '@task-manager/shared/model'

/** A frame of the live channel: only what the rules below read. */
export interface LiveEvent {
  type: string
  taskId?: string
  /** The task as it is now (task.changed on a channel of protocol 2). */
  task?: Task
  message?: { id?: string; taskId?: string | null }
}

export interface Reactions {
  /** Reload the list: GET /api/workspace. */
  workspace: boolean
  /** Reload the unread counters of the chats: GET /api/chats/unread. */
  unread: boolean
  /** Reload the bell: GET /api/notifications/unread. */
  bell: boolean
}

/** The web waits this long for a quiet moment before it reloads (a burst of events costs one reload). */
export const DEBOUNCE_MS = 300

export function reactionsTo(event: LiveEvent): Reactions {
  return {
    // The rest of the events that touch the list change it in place (applyToList), with no request.
    workspace: event.type === 'tasks.resync' || event.type === 'directory.changed' || (event.type === 'task.changed' && !event.task),
    unread: [
      'message.created',
      'message.deleted',
      'chat.read',
      'chat.changed',
      // Which task chats the person sees.
      'task.removed',
      'tasks.resync',
      'directory.changed',
    ].includes(event.type),
    bell: event.type === 'notifications.changed',
  }
}

/** What an event is called when the action that caused it is looked for: `task.changed:<task id>`, `message.created:<message id>`. */
export function eventKey(event: LiveEvent): string | null {
  if (event.type === 'task.changed' && event.taskId) return `task.changed:${event.taskId}`
  if (event.type === 'message.created' && event.message?.id) return `message.created:${event.message.id}`
  return null
}

/**
 * The tasks of the client's list after an event the web applies in place (liveTasks.ts changeList), so that the next action is chosen on
 * a list that follows the others, as a person's does: a task that came in the event replaces the one held (the older of the two by
 * `updatedAt` is dropped) or is added when the list would hold it; a task that was taken away goes. The same array when nothing changes.
 * The counters of the cards are not kept: no action reads them.
 *
 * `doneSince` is the window of the done tasks when the server cut the list (WorkspaceDto.doneSince).
 */
export function applyToList(tasks: readonly Task[], event: LiveEvent, doneSince?: string): readonly Task[] {
  if (event.type === 'task.removed' && event.taskId) {
    return tasks.some((held) => held.id === event.taskId) ? tasks.filter((held) => held.id !== event.taskId) : tasks
  }
  const fresh = event.type === 'task.changed' ? event.task : undefined
  if (!fresh) return tasks
  const held = tasks.find((task) => task.id === fresh.id)
  if (held) {
    if (Date.parse(fresh.updatedAt) < Date.parse(held.updatedAt)) return tasks
    return tasks.map((task) => (task.id === fresh.id ? fresh : task))
  }
  // Done before the window, and not a subtask of a task held: it is for the archive, not for the list.
  const old = fresh.status === 'done' && doneSince !== undefined && !(fresh.completedAt !== null && Date.parse(fresh.completedAt) >= Date.parse(doneSince))
  if (old && !(fresh.parentId !== null && tasks.some((task) => task.id === fresh.parentId))) return tasks
  return [...tasks, fresh]
}
