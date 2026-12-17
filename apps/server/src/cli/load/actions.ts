// The actions the load generator makes as a client: a message in a task chat, an edit of a task, a new task, a completion — each
// through the usual route of the API, only what the person could do on their screen (judged on their own copy of the list).
// Pure: the runner sends what this decides.
import { buildOrg, canAssign, type Actor, type WorkspaceDto } from '@task-manager/shared/model'
import type { Rng } from './rng'
import { chatMessage, taskDescription, taskTitle } from './vocab'

export type ActionKind = 'message' | 'edit' | 'create' | 'complete'

/** How often each kind is tried: mostly talk, then edits, then new tasks and completions. */
export const ACTION_MIX: readonly (readonly [ActionKind, number])[] = [
  ['message', 0.5],
  ['edit', 0.2],
  ['create', 0.15],
  ['complete', 0.15],
]

export interface PlannedAction {
  kind: ActionKind
  method: 'POST' | 'PATCH'
  path: string
  json: Record<string, unknown>
  /** The task it is about; null for a new one (its id is in the answer). */
  taskId: string | null
}

const DAY_MS = 86_400_000
export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

/**
 * The request of one action of this kind for the person whose list this is, or null when there is nothing to do it with (no open
 * task they may edit, say). `today` is the Moscow date; due dates are set from it.
 */
export function chooseAction(kind: ActionKind, workspace: WorkspaceDto, rng: Rng, today: string): PlannedAction | null {
  const me = workspace.me
  const owner = me.role === 'owner'
  const open = workspace.tasks.filter((task) => task.status !== 'done')

  if (kind === 'message') {
    if (open.length === 0) return null
    const task = rng.pick(open)
    return { kind, method: 'POST', path: `/api/chats/${task.id}/messages`, json: { body: chatMessage(rng, 'update') }, taskId: task.id }
  }

  if (kind === 'edit') {
    // Author or owner (policy.ts: `edit` and `changeDue`).
    const mine = open.filter((task) => owner || task.authorId === me.id)
    if (mine.length === 0) return null
    const task = rng.pick(mine)
    const json = rng.chance(0.5) ? { dueDate: addDays(today, rng.int(1, 14)) } : { description: taskDescription(rng) }
    return { kind, method: 'PATCH', path: `/api/tasks/${task.id}`, json, taskId: task.id }
  }

  if (kind === 'complete') {
    // Whoever drives the task, with no open subtask and no document still owed.
    const finishable = open.filter(
      (task) =>
        (owner || task.authorId === me.id || (task.responsibleId === me.id && task.declinedAt === null)) &&
        task.subtasks.done === task.subtasks.total &&
        !(task.requiresDocument && task.attachmentCount === 0),
    )
    if (finishable.length === 0) return null
    const task = rng.pick(finishable)
    return { kind, method: 'POST', path: `/api/tasks/${task.id}/transition`, json: { to: 'done' }, taskId: task.id }
  }

  // A new task for oneself or for someone the person may give tasks to (canAssign): mostly their own people.
  const actor: Actor = { id: me.id, role: me.role, isAdmin: me.isAdmin, rights: me.rights }
  const org = buildOrg(workspace.users.map((user) => ({ id: user.id, role: user.role, managerId: user.managerId, disabled: user.disabled })))
  const assignable = workspace.users.filter((user) => !user.disabled && canAssign(actor, user.id, org))
  const below = assignable.filter((user) => user.id !== me.id && org.isBelow(user.id, me.id))
  const pool = below.length > 0 && rng.chance(0.7) ? below : assignable
  if (pool.length === 0) return null
  return {
    kind,
    method: 'POST',
    path: '/api/tasks',
    json: {
      title: taskTitle(rng),
      description: taskDescription(rng),
      responsibleId: rng.pick(pool).id,
      priority: 'medium',
      dueDate: addDays(today, rng.int(1, 21)),
    },
    taskId: null,
  }
}

/** The key of the event the action calls: the one clients wait for to count the delay (reactions.ts eventKey). */
export function expectedEventKey(action: PlannedAction, answer: { id?: string } | null): string | null {
  if (action.kind === 'message') return answer?.id ? `message.created:${answer.id}` : null
  const taskId = action.taskId ?? answer?.id
  return taskId ? `task.changed:${taskId}` : null
}
