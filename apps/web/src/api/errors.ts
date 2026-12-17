import type { ApiError, ApiErrorCode } from '@task-manager/shared/model'
import { plural } from '../dates'
import { ApiRequestError, ForeignAnswerError, ServerUnavailableError } from './http'

/** A problem found before the request is sent; its message is already for the user. */
export class FormError extends Error {}

const MESSAGES: Record<ApiErrorCode, string> = {
  unauthorized: 'Сессия закончилась — войдите снова.',
  forbidden: 'Недостаточно прав для этого действия.',
  not_found: 'Не найдено: возможно, запись удалена или недоступна вам.',
  validation: 'Проверьте заполнение полей.',
  invalid_credentials: 'Неверный логин или пароль.',
  invalid_code: 'Неверный код. Проверьте время на телефоне и введите новый код.',
  challenge_expired: 'Время на ввод кода истекло. Войдите заново.',
  throttled: 'Слишком много попыток.',
  invite_invalid: 'Ссылка недействительна, попросите новую у администратора.',
  weak_password: 'Пароль слишком простой.',
  last_admin: 'Это последний администратор — сначала назначьте другого.',
  login_taken: 'Такой логин уже занят.',
  cannot_invite: 'Приглашать могут администратор и те, у кого есть подчинённые.',
  manager_cycle: 'Нельзя подчинить человека ему самому или его подчинённому.',
  has_subordinates: 'Сначала передайте подчинённых другому руководителю.',
  invalid_transition: 'Статус задачи уже изменился. Обновите страницу.',
  document_required: 'Сначала прикрепите документ в блоке «Файлы».',
  result_required: 'Опишите результат: не менее 10 символов без пробелов по краям.',
  comment_required: 'Нужен комментарий.',
  subtasks_open: 'Сначала закройте подзадачи или попросите постановщика завершить задачу вместе с ними.',
  subtask_document_required: 'Нельзя завершить задачу вместе с подзадачами: у некоторых обязателен документ, а файлов нет.',
  subtask_result_required: 'Сначала сдайте результат каждой подзадачи, для которой он обязателен.',
  hot_limit: 'У ответственного уже есть горящая задача — вторую поставить нельзя.',
  due_request_pending: 'Запрос на перенос срока уже ждёт решения постановщика.',
  conflict: 'Данные успели измениться. Обновите страницу.',
  name_taken: 'Такое название уже есть.',
  actor_changed: 'Ваши права изменились. Обновите данные и повторите действие.',
  division_archived: 'Архивное подразделение нельзя выбрать для нового назначения.',
  division_in_use: 'Подразделение используется. Архивируйте его или явно перенесите связи.',
  unit_head_active: 'Сначала снимите или замените главу отдела.',
  unit_head_inactive: 'Глава отдела отключён. Сначала замените его.',
  unit_head_conflict: 'Сотрудники отдела должны находиться в ветке его главы.',
  head_plan_conflict: 'Проверьте назначения и план переводов.',
  stale_preview: 'Данные изменились. Получите новый предварительный просмотр.',
  foreign_subtasks: 'Есть подзадачи другого постановщика. Удалить весь набор нельзя.',
  confirm_required: 'Число людей изменилось — подтвердите ещё раз.',
  unavailable: 'Сервис сейчас не отвечает. Попробуйте позже.',
  internal: 'Ошибка на сервере. Попробуйте ещё раз чуть позже.',
}

export function apiErrorBody(error: unknown): ApiError | null {
  return error instanceof ApiRequestError ? error.body : null
}

export function errorCode(error: unknown): ApiErrorCode | null {
  return apiErrorBody(error)?.error ?? null
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 401
}

export function errorMessage(error: unknown): string {
  if (error instanceof FormError) return error.message
  if (error instanceof ServerUnavailableError) return 'Сервер не отвечает. Попробуйте ещё раз через несколько секунд.'
  // The start screen says the same: trying again by itself does not get past such a page. Its words are what the person sees
  // there (Tuna: «Требуется подтверждение», «подтвердить переход»); the button next to the text is «Открыть страницу подтверждения».
  if (error instanceof ForeignAnswerError) {
    return 'Вместо сервера ответила страница подтверждения перехода. Откройте её и подтвердите переход — приложение откроется снова.'
  }
  const body = apiErrorBody(error)
  if (!body) return 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.'
  if (body.error === 'throttled') return throttledMessage(body.retryAfterMs)
  if (body.error === 'subtask_document_required') return subtaskDocumentMessage(body)
  if (body.error === 'validation') {
    const hints = russianIssues(body.details)
    if (hints.length > 0) return `${MESSAGES.validation} ${hints.join('; ')}`
  }
  // The server may explain other cases more precisely (in Russian); these keep our wording.
  const serverText = !OUR_WORDING.has(body.error) && body.message && /[а-яё]/i.test(body.message) ? body.message : null
  return serverText ?? MESSAGES[body.error]
}

/** The start screen, which tries again by itself every few seconds. */
export function startupMessage(error: unknown): string {
  if (error instanceof ServerUnavailableError) return 'Сервер не отвечает. Попробуем снова через несколько секунд.'
  if (!apiErrorBody(error)) return 'Нет связи с сервером. Проверьте интернет — попробуем снова через несколько секунд.'
  return errorMessage(error)
}

const OUR_WORDING = new Set<ApiErrorCode>([
  'invalid_credentials',
  'challenge_expired',
  'invite_invalid',
  'weak_password',
  'hot_limit',
  'document_required',
  'subtask_document_required',
  'internal',
])

/** Which subtasks need their files before the task can be completed with them. */
function subtaskDocumentMessage(body: ApiError): string {
  const named = (body.subtasks ?? []).map((sub) => `«${sub.title}» (${sub.responsibleName})`)
  if (named.length === 0) return MESSAGES.subtask_document_required
  return `Нельзя завершить задачу вместе с подзадачами: у них обязателен документ, а файлов нет — ${named.join(', ')}. Приложите файлы в этих подзадачах и попробуйте снова.`
}

function throttledMessage(retryAfterMs?: number): string {
  if (!retryAfterMs) return `${MESSAGES.throttled} Попробуйте позже.`
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000))
  return `${MESSAGES.throttled} Попробуйте через ${minutes} ${plural(minutes, ['минуту', 'минуты', 'минут'])}.`
}

/** Messages out of a details list: strings or objects with `message` (zod issues). */
function messages(details: unknown): string[] {
  const list = Array.isArray(details)
    ? details
    : typeof details === 'object' && details !== null
      ? (Object.values(details).find(Array.isArray) ?? [])
      : []
  return list
    .map((item: unknown) => {
      if (typeof item === 'string') return item
      if (typeof item === 'object' && item !== null && typeof (item as { message?: unknown }).message === 'string') {
        return (item as { message: string }).message
      }
      return null
    })
    .filter((text): text is string => Boolean(text))
}

// Shared schemas carry Russian messages for user-facing rules; zod's own defaults are English and stay hidden.
function russianIssues(details: unknown): string[] {
  return [...new Set(messages(details).filter((text) => /[а-яё]/i.test(text)))]
}

const PASSWORD_PROBLEMS: Record<string, string> = {
  too_short: 'Слишком короткий пароль — нужно не меньше 10 символов.',
  too_long: 'Слишком длинный пароль.',
  equals_login: 'Пароль не должен совпадать с логином.',
}

/** For `weak_password`: what is wrong with the password (details are problem codes, the message is their text). */
export function passwordProblems(error: unknown): string[] {
  const body = apiErrorBody(error)
  if (body?.error !== 'weak_password') return []
  const known = messages(body.details)
    .map((code) => PASSWORD_PROBLEMS[code] ?? (/[а-яё]/i.test(code) ? code : null))
    .filter((text): text is string => Boolean(text))
  if (known.length > 0) return known
  return body.message ? body.message.split('. ').filter(Boolean) : []
}
