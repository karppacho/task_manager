import { responsibleIdsOf, TASK_RESULT_COMMENT_MIN, TaskResultComment, type Actor, type Task, type TaskDetailsDto } from '@task-manager/shared/model'

export type BulkTaskAction = 'start' | 'submit' | 'accept'
export const BULK_ACTION_LABELS: Record<BulkTaskAction, string> = {
  start: 'Принять в работу', submit: 'Отправить на проверку', accept: 'Принять результат',
}
export const BULK_ACTIONS: readonly BulkTaskAction[] = ['start', 'submit', 'accept']

/** List eligibility is a hint; every operation still uses freshly authorized details and the server policy. */
export function bulkTaskReason(action: BulkTaskAction, task: Task, viewer: Actor): string | null {
  if (action === 'accept') {
    if (task.status !== 'review') return 'Задача не находится на проверке.'
    return (task.viewerActions?.acceptResult ?? (viewer.id === task.authorId || viewer.role === 'owner')) ? null : 'Результат принимает постановщик или собственник.'
  }
  if (!responsibleIdsOf(task).includes(viewer.id)) return 'Это действие доступно только ответственному.'
  if (task.declinedAt !== null) return 'От задачи отказались: сначала требуется решение постановщика.'
  if (action === 'start') return task.status === 'new' ? null : 'Задача уже принята в работу или сдана.'
  return task.status === 'new' || task.status === 'in_progress' ? null : 'Результат уже сдан.'
}

export function bulkDetailsReason(action: BulkTaskAction, details: TaskDetailsDto): string | null {
  const { task, allowedActions: allowed } = details
  if (action === 'start') return allowed.start ? null : 'Принять эту задачу в работу сейчас нельзя.'
  if (action === 'accept' && (!allowed.acceptResult || task.status !== 'review')) return 'Принять этот результат сейчас нельзя.'
  if (action === 'submit' && !allowed.complete) return 'Сдать эту задачу сейчас нельзя.'
  if (details.subtasks.some(child => child.status !== 'done')) return 'Сначала завершите или отмените все подзадачи, включая проверку результатов.'
  if (action === 'accept' && !details.currentSubmission) return 'Данные сдачи недоступны. Обновите результат перед принятием.'
  if (action === 'accept' && task.requiresDocument && task.attachmentCount === 0) return 'В задаче отсутствует обязательный документ.'
  return null
}

/** A pending document permits confirmation; the runner must upload and recheck it before submitting. */
export function bulkSubmissionReason(details: TaskDetailsDto, text: string, pendingDocument = false): string | null {
  if (!TaskResultComment.safeParse(text).success) return 'Комментарий о результате слишком длинный.'
  if (details.task.requireResultComment && text.trim().length < TASK_RESULT_COMMENT_MIN) return 'Опишите результат: минимум 10 символов без пробелов по краям.'
  if (details.task.requiresDocument && details.task.attachmentCount === 0 && !pendingDocument) return 'Прикрепите документ к этой задаче.'
  return null
}
