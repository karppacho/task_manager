import type { Org } from './org'
import { hasRight } from './rights'
import { RequiredTaskResultComment } from './task-review'
import { responsibleIdsOf, type Actor, type Task, type TaskEvent, type TaskStatus } from './types'

// Access rules for the whole company. Pure functions, shared by server and web.

export type PolicyErrorCode =
  | 'invalid_transition'
  | 'forbidden'
  | 'document_required'
  | 'result_required'
  | 'comment_required'
  /** Open subtasks: the responsible cannot close the task; the author or owner has to confirm. */
  | 'subtasks_open'
  /** Closing together with subtasks, one of which needs a document and has none. */
  | 'subtask_document_required'
  | 'subtask_result_required'

export type PolicyResult = { ok: true } | { ok: false; code: PolicyErrorCode }

export type HotLimitResult = { ok: true } | { ok: false; code: 'hot_limit'; conflictingTaskId: string }

export interface VisibilityContext {
  /** The company tree; required so no caller can fall back to the old participants-only rule. */
  org: Org
  /** The parent task, when `task` is a subtask. */
  parent?: Task
  /** Everyone who participates in any subtask of `task`. */
  subtaskParticipantIds?: string[]
}

export interface TransitionOptions {
  org?: Org
  comment?: string
  resultComment?: string
  cancelled?: boolean
  /** All subtasks of the task, closed ones included; without them the subtask rules are not applied. */
  subtasks?: readonly Task[]
  /** The author or the owner confirmed closing the task together with its open subtasks. */
  withSubtasks?: boolean
}

export interface AllowedActions {
  /** «Взять в работу»: the responsible accepts the task. */
  start: boolean
  /** «Отказаться» with a comment. */
  decline: boolean
  complete: boolean
  /** Dedicated result decisions; only the actual author or owner. */
  acceptResult?: boolean
  returnResult?: boolean
  cancel: boolean
  /** The actual author or a manager above every responsible can remove the task in any state. */
  remove: boolean
  reopen: boolean
  edit: boolean
  changeDue: boolean
  requestDueChange: boolean
  decideDueRequest: boolean
  setHot: boolean
  setPriority: boolean
  manageCoexecutors: boolean
  addSubtask: boolean
  comment: boolean
  /** «Напомнить»: push the responsible now (cooldown PING_COOLDOWN_MINUTES, checked by the server). */
  ping: boolean
}

const OK: PolicyResult = { ok: true }
const fail = (code: PolicyErrorCode): PolicyResult => ({ ok: false, code })

const isOwner = (actor: Actor) => actor.role === 'owner'
/** The owner, and whoever changes others' tasks as the owner does (right 11). */
const actsAsOwner = (actor: Actor) => isOwner(actor) || hasRight(actor, 'edit_tasks')
const isAuthor = (actor: Actor, task: Task) => task.authorId === actor.id
const isResponsible = (actor: Actor, task: Task) => responsibleIdsOf(task).includes(actor.id)
export const managesTaskTeam = (actor: Actor, task: Task, org?: Org) =>
  !!org && responsibleIdsOf(task).every(id => org.isBelow(id, actor.id))
export const canRemoveTask = (actor: Actor, task: Task, org: Org) => isAuthor(actor, task) || managesTaskTeam(actor, task, org)
const isAuthorOrOwner = (actor: Actor, task: Task, org?: Org) => actsAsOwner(actor) || isAuthor(actor, task) || managesTaskTeam(actor, task, org)
export const canReviewTask = (actor: Actor, task: Task, org?: Org) => actor.role === 'owner' || isAuthor(actor, task) ||
  (managesTaskTeam(actor, task, org) && (task.visibility !== 'private' || org!.isBelow(task.authorId, actor.id)))

/** A task-specific attribution; the persisted author remains the authority for actions. */
export function visibleAuthorId(task: Pick<Task, 'visibility' | 'authorId'>, viewerId: string, org: Org): string {
  if ((task.visibility !== 'private' && task.visibility !== 'open') || viewerId === task.authorId) return task.authorId
  const root = org.directionRootOf(viewerId)
  return root && task.authorId !== root && org.isBelow(root, task.authorId) ? root : task.authorId
}
const isDeclined = (task: Task) => task.declinedAt !== null
/** Who may move a task forward; a responsible who declined it has stepped back. */
const isDriver = (actor: Actor, task: Task, org?: Org) =>
  isAuthorOrOwner(actor, task, org) || (isResponsible(actor, task) && !isDeclined(task))
const hasComment = (comment?: string) => (comment ?? '').trim().length > 0

/** Subtasks that are not done yet. */
export function openSubtasks<T extends Pick<Task, 'status'>>(subtasks: readonly T[]): T[] {
  return subtasks.filter((subtask) => subtask.status !== 'done')
}

/** Open subtasks that need a document and have no file: they block closing the task together with them. */
export function subtasksWithoutDocument<T extends Pick<Task, 'status' | 'requiresDocument' | 'attachmentCount'>>(
  subtasks: readonly T[],
): T[] {
  return openSubtasks(subtasks).filter((subtask) => subtask.requiresDocument && subtask.attachmentCount === 0)
}

/** Who may close a task together with its open subtasks: the author, the owner and right 11. */
export function canCloseWithSubtasks(actor: Actor, task: Task): boolean {
  return isAuthorOrOwner(actor, task)
}

/** Author, responsible and coexecutors. */
export function participantIds(task: Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds'>): string[] {
  return [task.authorId, ...responsibleIdsOf(task), ...task.coexecutorIds]
}

/** Author, responsible or coexecutor. */
export function isParticipant(actorId: string, task: Task): boolean {
  return participantIds(task).includes(actorId)
}

/**
 * The owner and those who see all tasks (right 5; administrators hold it) see everything. Anyone else sees a task when
 * they, or someone below them in the tree, take part in it, in its parent (for a subtask) or in one of its subtasks.
 * Direct observation adds this task alone. Open tasks are also visible to their selected audience,
 * including an employee's additional departments and offices.
 */
type TaskAccess = Pick<Task, 'authorId' | 'responsibleId' | 'responsibleIds' | 'parentId' | 'coexecutorIds' | 'observerIds' | 'visibility' | 'audienceOfficeIds' | 'audienceUnitIds'>
export function canSee(actor: Actor, task: TaskAccess, ctx: VisibilityContext): boolean {
  return canSeeNormally(actor, task, ctx) || canSeeThroughTaskVisibilityScope(actor, task)
}

function canSeeNormally(actor: Actor, task: TaskAccess, ctx: VisibilityContext): boolean {
  if (task.observerIds.includes(actor.id) || canSeeThroughParticipation(actor, task, ctx)) return true
  if (ctx.parent && ctx.parent.id === task.parentId && responsibleIdsOf(ctx.parent).includes(actor.id)) return true
  if (task.visibility !== 'open') return false
  const member = ctx.org.membershipOf(actor.id)
  return !!member && (!!member.unitId && !!task.audienceUnitIds?.includes(member.unitId) ||
    !!member.officeId && !!task.audienceOfficeIds?.includes(member.officeId))
}

function canSeeThroughTaskVisibilityScope(actor: Actor, task: TaskAccess): boolean {
  const scope = actor.taskVisibilityScope
  return task.visibility === 'open' && !!scope && (
    task.audienceUnitIds?.some(id => scope.unitIds.includes(id)) === true ||
    task.audienceOfficeIds?.some(id => scope.officeIds.includes(id)) === true
  )
}

/** A personal selection provides reading while actions still require the ordinary visibility rules. */
export function isScopeOnlyTaskReader(actor: Actor, task: TaskAccess, ctx: VisibilityContext): boolean {
  return canSeeThroughTaskVisibilityScope(actor, task) && !canSeeNormally(actor, task, ctx)
}

/** Existing task access: observation never propagates through the tree or a task family. */
export function canSeeThroughParticipation(actor: Actor, task: TaskAccess, ctx: VisibilityContext): boolean {
  if (hasRight(actor, 'see_all_tasks')) return true
  const scope = ctx.org.subtreeOf(actor.id)
  const inScope = (ids: readonly string[]) => ids.some((id) => scope.has(id))
  if (inScope(participantIds(task))) return true
  if (task.visibility === 'private' || task.visibility === 'open') return false
  if (ctx.parent && ctx.parent.id === task.parentId && (!ctx.parent.visibility || ctx.parent.visibility === 'legacy') && inScope(participantIds(ctx.parent))) return true
  return inScope(ctx.subtaskParticipantIds ?? [])
}

/** Only the actual author or owner manages observers; delegated task editing is insufficient. */
export function canManageObservers(actor: Actor, task: Task): boolean {
  return task.status !== 'done' && (isAuthor(actor, task) || isOwner(actor))
}

/** Observation adds file reading and discussion, not task document management. */
export function canUploadTaskFiles(actor: Actor, task: Task, ctx: VisibilityContext): boolean {
  return task.status !== 'done' && task.status !== 'review' && canSeeThroughParticipation(actor, task, ctx)
}

/**
 * Whom the actor may give a task to (responsible, coexecutor, subtask): an active person who is the
 * actor or on the actor's level or lower, in any branch. Never upwards; the owner only by the owner.
 */
export function canAssign(actor: Actor, targetId: string, org: Org): boolean {
  if (!org.isActive(targetId)) return false
  if (targetId === actor.id) return true
  if (targetId === org.ownerId) return isOwner(actor)
  return org.levelOf(targetId) >= org.levelOf(actor.id)
}

export function canCreateSubtask(actor: Actor, parent: Task, assigneeId: string, org: Org): boolean {
  return canAddSubtaskTo(actor, parent, org) && canAssign(actor, assigneeId, org)
}

function canAddSubtaskTo(actor: Actor, parent: Task, org?: Org): boolean {
  if (parent.parentId !== null || parent.status === 'done' || parent.status === 'review') return false
  return isDriver(actor, parent, org)
}

export function checkTransition(
  actor: Actor,
  task: Task,
  to: TaskStatus,
  opts: TransitionOptions = {},
): PolicyResult {
  const from = task.status
  const cancelled = opts.cancelled === true

  if (cancelled) {
    // Cancel = close as done with a mark; only from an open status.
    if (to !== 'done' || from === 'done') return fail('invalid_transition')
    if (!isAuthorOrOwner(actor, task, opts.org)) return fail('forbidden')
    if (!hasComment(opts.comment)) return fail('comment_required')
    return OK
  }

  // Decisions about an already submitted result go through the ID-bound review operation.
  if (from === 'review') return fail('invalid_transition')

  if (from === 'new' && to === 'in_progress') {
    // Taking a task into work is the responsible's acceptance; a declined task waits for the author.
    return isResponsible(actor, task) && !isDeclined(task) ? OK : fail('forbidden')
  }

  if ((from === 'new' || from === 'in_progress') && (to === 'done' || to === 'review')) {
    if (!isResponsible(actor, task) || isDeclined(task)) return fail('forbidden')
    if (task.requiresDocument && task.attachmentCount === 0) return fail('document_required')
    if (task.requireResultComment && !RequiredTaskResultComment.safeParse(opts.resultComment ?? '').success) return fail('result_required')
    const open = openSubtasks(opts.subtasks ?? [])
    if (open.length > 0) return fail('subtasks_open')
    return OK
  }

  if (from === 'done' && to === 'in_progress') {
    if (!canReviewTask(actor, task, opts.org)) return fail('forbidden')
    if (!hasComment(opts.comment)) return fail('comment_required')
    return OK
  }

  return fail('invalid_transition')
}

/** «Отказаться»: the responsible (not the author) of a task waiting for acceptance, with a reason. */
export function checkDecline(actor: Actor, task: Task, comment?: string): PolicyResult {
  if (!isResponsible(actor, task) || isAuthor(actor, task)) return fail('forbidden')
  if (task.status !== 'new' || isDeclined(task)) return fail('invalid_transition')
  if (!hasComment(comment)) return fail('comment_required')
  return OK
}

const READ_ONLY_ACTIONS: AllowedActions = {
  start: false,
  decline: false,
  complete: false,
  acceptResult: false,
  returnResult: false,
  cancel: false,
  remove: false,
  reopen: false,
  edit: false,
  changeDue: false,
  requestDueChange: false,
  decideDueRequest: false,
  setHot: false,
  setPriority: false,
  manageCoexecutors: false,
  addSubtask: false,
  comment: false,
  ping: false,
}

/**
 * What the UI may offer. Flags reflect permission and task state only;
 * input-dependent checks (comments, attached document) stay in checkTransition / checkDecline.
 */
export function allowedActions(actor: Actor, task: Task, ctx: VisibilityContext): AllowedActions {
  if (isScopeOnlyTaskReader(actor, task, ctx)) return { ...READ_ONLY_ACTIONS }
  const authorOrOwner = isAuthorOrOwner(actor, task, ctx.org)
  const driver = isDriver(actor, task, ctx.org)
  const responsible = isResponsible(actor, task)
  const declined = isDeclined(task)
  const done = task.status === 'done'
  const frozen = done || task.status === 'review'
  const hot = task.priority === 'hot'

  return {
    start: responsible && !declined && task.status === 'new',
    decline: responsible && !isAuthor(actor, task) && !declined && task.status === 'new',
    complete: responsible && !declined && !frozen,
    acceptResult: canReviewTask(actor, task, ctx.org) && task.status === 'review',
    returnResult: canReviewTask(actor, task, ctx.org) && task.status === 'review',
    cancel: authorOrOwner && !done,
    remove: canRemoveTask(actor, task, ctx.org),
    reopen: canReviewTask(actor, task, ctx.org) && done && ctx.parent?.status !== 'review',
    // A done task is frozen: the only way to change it is to reopen it first.
    edit: authorOrOwner && !frozen,
    changeDue: authorOrOwner && !frozen,
    requestDueChange: responsible && !isAuthor(actor, task) && !frozen && !hot && !declined,
    decideDueRequest: authorOrOwner && !frozen,
    // «Горит» on any visible task: right 9 as well.
    setHot: (authorOrOwner || hasRight(actor, 'set_hot')) && !frozen,
    // The flag and the due date of a hot task stay with its author and the owner, like any task; right 9 may take the
    // flag off (setPriority of a hot task only).
    setPriority: (authorOrOwner || (hot && hasRight(actor, 'set_hot'))) && !frozen,
    manageCoexecutors: driver && !frozen,
    addSubtask: canAddSubtaskTo(actor, task, ctx.org),
    comment: !done && (task.observerIds.includes(actor.id) || canSeeThroughParticipation(actor, task, ctx)),
    // Those waiting for the result (the author, the owner, right 11); nobody pings themselves, and a declined task has
    // nobody to ping.
    ping: authorOrOwner && !frozen && !declined && !responsible,
  }
}

/**
 * At most one open hot task per responsible.
 * `responsibleOpenHotTaskIds` are the responsible's hot tasks that are not done and not declined.
 */
export function checkHotLimit(responsibleOpenHotTaskIds: string[], taskId: string): HotLimitResult {
  const conflictingTaskId = responsibleOpenHotTaskIds.find((id) => id !== taskId)
  return conflictingTaskId === undefined
    ? { ok: true }
    : { ok: false, code: 'hot_limit', conflictingTaskId }
}

export type OwnerNotice = 'immediate' | 'digest'

const OWNER_NOTICE: Record<TaskEvent, OwnerNotice | null> = {
  task_commented: null,
  task_submitted: null,
  task_returned: null,
  observers_changed: null,
  task_reopened: 'immediate',
  task_overdue: 'immediate',
  hot_set: 'immediate',
  task_created: 'digest',
  task_completed: 'digest',
  task_cancelled: 'digest',
  task_declined: 'digest',
  due_changed: 'digest',
  due_change_requested: 'digest',
  task_started: null,
  task_pinged: null,
  // Addressed to the responsible, not the owner.
  due_change_decided: null,
  due_reminder: null,
  task_updated: null,
  coexecutors_changed: null,
  checklist_item_added: null,
  checklist_item_updated: null,
  checklist_item_removed: null,
}

/**
 * How the owner hears about an event; `actor === null` is a system event. Only tasks set or carried
 * by a director (a direct report of the owner) count — with a whole company anything else is noise.
 */
export function ownerNotice(event: TaskEvent, actor: Actor | null, concernsDirector: boolean): OwnerNotice | null {
  if (actor && isOwner(actor)) return null
  if (!concernsDirector) return null
  return OWNER_NOTICE[event]
}
