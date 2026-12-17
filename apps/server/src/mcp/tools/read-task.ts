import { responsibleIdsOf } from '@task-manager/shared/model'
import {
  canCloseWithSubtasks,
  checkDecline,
  checkTransition,
  moscowParts,
  openSubtasks,
  PING_COOLDOWN_MINUTES,
  TASK_STATUSES,
  type Actor,
  type AllowedActions,
  type PolicyResult,
  type Task,
  type TaskEventDto,
} from '@task-manager/shared/model'
import { z } from 'zod'

/** get_task: what the person may do with the task, what stands in the way, and the shapes of the card. */

/** The actions a card names; each one is a tool (see ACTION_TOOLS). */
export const ACTIONS = [
  'accept',
  'decline',
  'complete',
  'accept_result',
  'return_result',
  'manage_observers',
  'reopen',
  'cancel',
  'edit',
  'change_due',
  'request_due_change',
  'decide_due_request',
  'set_hot',
  'set_priority',
  'manage_coexecutors',
  'add_subtask',
  'comment',
  'edit_checklist',
  'remind',
  'set_personal_reminder',
] as const
export type ActionName = (typeof ACTIONS)[number]

export const ACTION_LABELS: Record<ActionName, string> = {
  accept: 'взять в работу',
  decline: 'отказаться',
  complete: 'сдать результат',
  accept_result: 'принять результат',
  return_result: 'вернуть результат на доработку',
  manage_observers: 'изменить наблюдателей',
  reopen: 'вернуть в работу',
  cancel: 'отменить',
  edit: 'изменить',
  change_due: 'сменить срок',
  request_due_change: 'попросить перенос срока',
  decide_due_request: 'решить перенос срока',
  set_hot: 'поставить «Горит»',
  set_priority: 'сменить приоритет',
  manage_coexecutors: 'менять соисполнителей',
  add_subtask: 'добавить подзадачу',
  comment: 'комментировать',
  edit_checklist: 'править чек-лист',
  remind: 'напомнить',
  set_personal_reminder: 'напомнить себе',
}

/** Which tool does which action; goes into the description of get_task. */
export const ACTION_TOOLS =
  'accept → accept_task (взять в работу); decline → decline_task; complete → submit_task_result; accept_result → accept_task_result; return_result → return_task_result; manage_observers → set_task_observers; reopen → change_status in_progress с причиной (comment); ' +
  'cancel → cancel_task; edit → update_task; change_due → update_task due_date; request_due_change → update_task due_date + reason; ' +
  'decide_due_request → decide_due_request; set_hot → update_task priority=hot или request_hot; set_priority → update_task priority; ' +
  'manage_coexecutors → update_task (соисполнители); add_subtask → create_task с parent_id; comment → add_comment; ' +
  'edit_checklist → checklist_add / checklist_update / checklist_remove; remind → remind_task; set_personal_reminder → create_task_reminder / list_my_task_reminders / update_task_reminder / cancel_task_reminder'

/** The actions open to the person now: the policy flags of the web card, named for the assistant. */
export function allowedActionNames(allowed: AllowedActions, manageObservers = false, personalReminder = false): ActionName[] {
  const open: Record<ActionName, boolean> = {
    accept: allowed.start,
    decline: allowed.decline,
    complete: allowed.complete,
    accept_result: allowed.acceptResult === true,
    return_result: allowed.returnResult === true,
    manage_observers: manageObservers,
    reopen: allowed.reopen,
    cancel: allowed.cancel,
    edit: allowed.edit,
    change_due: allowed.changeDue,
    request_due_change: allowed.requestDueChange,
    decide_due_request: allowed.decideDueRequest,
    set_hot: allowed.setHot,
    set_priority: allowed.setPriority,
    manage_coexecutors: allowed.manageCoexecutors,
    add_subtask: allowed.addSubtask,
    comment: allowed.comment,
    // As in the service: whoever edits the task or drives it changes the checklist.
    edit_checklist: allowed.edit || allowed.manageCoexecutors,
    remind: allowed.ping,
    set_personal_reminder: personalReminder,
  }
  return ACTIONS.filter((action) => open[action])
}

export interface BlockedReason {
  action: ActionName
  /** The code of the web API's refusal (document_required, comment_required, forbidden, …). */
  code: string
  message: string
}

export interface BlockInput {
  actor: Actor
  task: Task
  allowed: AllowedActions
  /** The same flags if the task were not hot: tells «the role allows it, the hot flag does not». */
  allowedIfNotHot: AllowedActions
  hasPendingDueRequest: boolean
  /** The last «Напомнить» (task_pinged), if any. */
  lastPingAt: Date | null
  now: Date
  /** Opens the task on its files (`?task=<id>&attach=1`): where the person attaches a file. */
  attachUrl: string
  /** attach_file is among the tools of this connection (ChatGPT). */
  canAttachFiles: boolean
  /** The task's subtasks (closed ones too); with `nameOf` they let the card say which open subtasks hold up completion. */
  subtasks?: readonly Task[]
  /** «Имя Фамилия» of a user. */
  nameOf?: (userId: string) => string
}

/** An open subtask as the assistant is told about it: «• id «название» — исполнитель». */
export interface SubtaskLine {
  id: string
  title: string
  responsible: string
}

export const subtaskLines = (lines: readonly SubtaskLine[]): string =>
  lines.map((line) => `• ${line.id} «${line.title}» — ${line.responsible}`).join('\n')

/**
 * Each child needs its own completion and review; the compatibility flag cannot bypass either.
 */
export function subtasksOpenHint(lines: readonly SubtaskLine[], _canConfirm: boolean, _authorName: string): string {
  return `Задачу нельзя сдать, пока не закрыты подзадачи:\n${subtaskLines(lines)}\nСначала завершите с проверкой либо отмените каждую подзадачу. with_subtasks=true не обходит результат и проверку подзадач.`
}

/** What to do when a file is missing: the same words wherever the assistant is told about it. */
export function documentHint(attachUrl: string, canAttachFiles: boolean): string {
  const viaLink = `Дайте пользователю ссылку ${attachUrl}: задача откроется на блоке файлов, там нужно нажать «Прикрепить».`
  return canAttachFiles
    ? `Если пользователь приложил файл в этот чат — вызовите attach_file. Иначе: ${viaLink}`
    : `Файл из чата в приложение не передать. ${viaLink}`
}

const REASON_FOR: Partial<Record<ActionName, string>> = { reopen: 'Вернуть в работу', cancel: 'Отменить', decline: 'Отказаться' }
const needReason = (action: ActionName) => `${REASON_FOR[action] ?? 'Выполнить это'} можно только с причиной: если пользователь её не назвал, спросите.`

/**
 * What stands in the way of the actions the role allows, or needs input first. Asked of the policy itself
 * (checkTransition, checkDecline), so the card and the refusal of the action always agree.
 */
export function blockedReasons(input: BlockInput): BlockedReason[] {
  const { actor, task, allowed } = input
  const found: BlockedReason[] = []
  const add = (action: ActionName, code: string, message: string) => found.push({ action, code, message })
  const ask = (action: ActionName, result: PolicyResult) => {
    if (result.ok) return
    if (result.code === 'document_required') {
      add(action, result.code, `Нужен документ: у задачи отмечено «нужен для завершения», а файлов нет. ${documentHint(input.attachUrl, input.canAttachFiles)} Когда файл приложен, задачу можно завершать.`)
    } else if (result.code === 'subtasks_open' && input.subtasks && input.nameOf) {
      const name = input.nameOf
      const lines = openSubtasks(input.subtasks).map((sub) => ({ id: sub.id, title: sub.title, responsible: name(sub.responsibleId) }))
      add(action, result.code, subtasksOpenHint(lines, canCloseWithSubtasks(actor, task), name(task.authorId)))
    } else if (result.code === 'comment_required') {
      add(action, result.code, needReason(action))
    } else if (result.code === 'result_required') {
      add(action, result.code, 'Для каждой сдачи нужен свежий result_comment: минимум 10 символов после trim. Старый результат не подставляйте; причину действия передают отдельно в comment.')
    } else if (action === 'decline' && result.code === 'forbidden') {
      add(action, result.code, 'Нельзя отказаться от задачи, которую вы поставили себе сами. Если она не нужна — отмените её.')
    } else {
      add(action, result.code, 'Сейчас это действие недоступно.')
    }
  }

  if (allowed.complete) ask('complete', checkTransition(actor, task, 'done', { subtasks: input.subtasks }))
  if (allowed.returnResult) add('return_result', 'comment_required', 'Нужна причина возврата в comment (1–10000 символов после trim). submission_event_id берётся из current_submission этой карточки.')
  if (allowed.reopen) ask('reopen', checkTransition(actor, task, 'in_progress'))
  if (allowed.cancel) ask('cancel', checkTransition(actor, task, 'done', { cancelled: true }))
  // Declining: the responsible of a task waiting for acceptance; the policy knows why one's own task is refused.
  if (responsibleIdsOf(task).includes(actor.id) && task.status === 'new' && task.declinedAt === null) ask('decline', checkDecline(actor, task))

  if (!allowed.requestDueChange && input.allowedIfNotHot.requestDueChange) {
    add('request_due_change', 'forbidden', 'Срок горящей задачи ответственный не переносит и не просит перенести: об изменении срока нужно говорить с постановщиком.')
  }
  if (allowed.requestDueChange && input.hasPendingDueRequest) {
    add('request_due_change', 'due_request_pending', 'Запрос на перенос срока уже отправлен и ждёт решения постановщика.')
  }
  if (task.status === 'done') {
    add('comment', 'forbidden', 'Задача завершена — чат только для чтения. Писать можно после возврата задачи в работу.')
    if (allowed.reopen) add('edit', 'forbidden', 'Завершённая задача заморожена: чтобы изменить её, сначала верните в работу (с причиной).')
  }
  if (allowed.ping && input.lastPingAt) {
    const waitMs = input.lastPingAt.getTime() + PING_COOLDOWN_MINUTES * 60_000 - input.now.getTime()
    if (waitMs > 0) {
      add('remind', 'conflict', `Уже напоминали в ${moscowParts(input.lastPingAt).time.slice(0, 5)} по Москве. Повторить можно через ${Math.ceil(waitMs / 60_000)} мин.`)
    }
  }
  return found
}

/** The newest «Напомнить» in the history (events come newest first). */
export function lastPingOf(events: readonly TaskEventDto[]): Date | null {
  const ping = events.find((event) => event.type === 'task_pinged')
  return ping ? new Date(ping.at) : null
}

// ---------- the shapes of the card (outputSchema) ----------

export const TaskRefOut = z.strictObject({ id: z.string(), title: z.string() })

export const SubtaskOut = z.strictObject({
  id: z.string(),
  title: z.string(),
  status: z.enum(TASK_STATUSES),
  responsible: z.string(),
  due_date: z.string(),
  overdue: z.boolean(),
})

export const ChecklistItemOut = z.strictObject({ id: z.string(), text: z.string(), done: z.boolean() })

export { FileOut } from '../file-ref'

export const BlockedOut = z.strictObject({
  action: z.enum(ACTIONS),
  code: z.string(),
  message: z.string(),
})

export const DueRequestOut = z.strictObject({
  id: z.string(),
  new_due_date: z.string(),
  new_due_time: z.string().nullable(),
  reason: z.string(),
  requested_by: z.string(),
})

export const HotRequestOut = z.strictObject({
  id: z.string(),
  asking_task: TaskRefOut.describe('Задача, которой нужен «Горит»'),
  holder_task: TaskRefOut.describe('Горящая задача исполнителя, с которой просят снять флаг'),
  requested_by: z.string(),
  comment: z.string().nullable(),
  waiting_for_me: z.boolean().describe('true — отвечать на запрос должен сам пользователь'),
})
