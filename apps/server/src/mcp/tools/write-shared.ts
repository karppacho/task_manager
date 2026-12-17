import { responsibleIdsOf } from '@task-manager/shared/model'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { firstWorkdayFrom, HOT_REQUEST_STATES, isWorkday, moscowParts, type HotRequestDto, type Task } from '@task-manager/shared/model'
import { z } from 'zod'
import type { ApiHttpError } from '../../http/errors'
import { fail, guard, type Directory, type Kit } from '../common'

/** Pieces shared by the write tools (write.ts, write-update.ts, write-status.ts, write-requests.ts). */

// ---------- a due date on a day off ----------

/** Not a ban: the task is made anyway, the answer carries this so the assistant can tell the person. */
export const DueWarningOut = z.object({
  due_date: z.string().describe('Назначенный срок YYYY-MM-DD'),
  nearest_workday: z.string().describe('Ближайший рабочий день YYYY-MM-DD'),
})
export type DueWarning = z.infer<typeof DueWarningOut>

/** null when the date is a working day. */
export function dueWarning(dueDate: string): DueWarning | null {
  return isWorkday(dueDate) ? null : { due_date: dueDate, nearest_workday: firstWorkdayFrom(dueDate) }
}

export const dueWarningText = (warning: DueWarning) =>
  `Срок выпадает на нерабочий день (выходной или праздник); ближайший рабочий — ${warning.nearest_workday}.`

/** Moscow wall clock, HH:MM. */
export const moscowClock = (at: Date) => moscowParts(at).time.slice(0, 5)

// ---------- refusals ----------

/** The person may not do it (rights, not the arguments). */
export const forbidden = (text: string, extra: { field?: string; details?: Record<string, unknown> } = {}) =>
  fail(text, { code: 'forbidden', category: 'forbidden', ...extra })

/** The task is in the wrong state for it, or a business rule says no. */
export const ruleBroken = (text: string, code = 'invalid_transition', extra: { field?: string; details?: Record<string, unknown> } = {}) =>
  fail(text, { code, category: 'rule', ...extra })

export const notFound = (text: string, extra: { field?: string; details?: Record<string, unknown> } = {}) =>
  fail(text, { code: 'not_found', category: 'not_found', ...extra })

/** The task changed after the caller read it (expected_updated_at); nothing was written. */
export const staleTask = () =>
  fail('Задачу уже изменили, прочитайте её заново (get_task).', { code: 'conflict', category: 'conflict', field: 'expected_updated_at' })

/** `expected` (any ISO spelling) is the same instant as `updatedAt`. */
export function sameInstant(expected: string, updatedAt: string): boolean {
  const time = Date.parse(expected)
  return !Number.isNaN(time) && new Date(time).toISOString() === updatedAt
}

/**
 * A service error in the common envelope (what guard() would make of it), with a note when part of the work is
 * already done: the assistant must not tell the person that nothing happened.
 */
export async function refusal(kit: Kit, error: unknown, note?: string): Promise<CallToolResult> {
  const result = await guard(kit.ctx, () => Promise.reject(error))
  if (!note || !result.isError) return result
  const first = result.content[0]
  const text = `${first?.type === 'text' ? first.text : ''} ${note}`.trim()
  return { ...result, content: [{ type: 'text', text }], structuredContent: { ...result.structuredContent, message: text } }
}

interface HotLimitContext {
  /** Name of the responsible whose slot is taken. */
  responsible: string
  /** The argument behind it: priority, or responsible when a hot task moves to someone who has one. */
  field: string
  /** The task exists already (update); false while creating one. */
  exists: boolean
  /** Creation for a team must confirm the specific holder that was shown. */
  confirmHolder?: boolean
  /** A done task is brought back: nothing can be replaced there. */
  reopen?: boolean
}

/** The service checks the whole team, access and task state; don't infer authority from a visible title or author. */
export function hotLimitFail(kit: Kit, dir: Directory, error: ApiHttpError, context: HotLimitContext): CallToolResult {
  const { conflictingTaskId, conflictingTaskTitle, conflictingTaskAuthorId } = error.body
  const canReplace = error.body.conflictingTaskCanReplace === true
  const holder = conflictingTaskTitle ? `«${conflictingTaskTitle}»` : 'другая задача'
  const author = conflictingTaskAuthorId ? dir.byId.get(conflictingTaskAuthorId) : undefined
  let text = `Одновременно может гореть только одна задача, а у ответственного (${context.responsible}) уже горит ${holder}.`
  if (context.reopen) {
    text += ' Сначала снимите «Горит» с той задачи (update_task с priority=high — это может её постановщик, собственник или сотрудник с правом на «Горит») или завершите её.'
  } else if (canReplace) {
    const confirmation = context.confirmHolder ? ` и replace_hot_task_id=${conflictingTaskId}` : ''
    text += ` Её можно заменить: она станет «Высокий», а эта — «Горит». Это меняет другую задачу — спросите пользователя и повторите вызов с replace_hot=true${confirmation}.`
  } else {
    text +=
      `${author ? ` Её поставил(а) ${kit.nameOf(dir, author.id)}.` : ''} Заменить её сразу вы не можете. ` +
      (context.exists
        ? 'Можно попросить постановщика уступить — request_hot для этой задачи.'
        : 'Повторите create_task с ask_hot=true: задача создастся с приоритетом «Высокий», а постановщику горящей задачи сразу уйдёт запрос «Горит» (в hot_comment — зачем он нужен, если пользователь сказал).') +
      ' Спросите пользователя, отправлять ли запрос.'
  }
  return fail(text, {
    code: 'hot_limit',
    category: 'conflict',
    field: context.field,
    details: {
      ...(conflictingTaskId ? { conflicting_task_id: conflictingTaskId } : {}),
      ...(conflictingTaskTitle ? { conflicting_task_title: conflictingTaskTitle } : {}),
      ...(conflictingTaskAuthorId ? { conflicting_task_author_id: conflictingTaskAuthorId } : {}),
      can_replace: canReplace,
    },
  })
}

// ---------- a request for «Горит» ----------

export const HotRequestOut = z.object({
  id: z.string(),
  task_id: z.string().describe('Задача, которой нужен «Горит»'),
  task_title: z.string(),
  holder_task_id: z.string().describe('Горящая задача ответственного, постановщик которой отвечает'),
  holder_task_title: z.string(),
  requested_by: z.string(),
  comment: z.string().nullable(),
  state: z.enum(HOT_REQUEST_STATES),
  created_at: z.string(),
  decided_by: z.string().nullable(),
  decision_comment: z.string().nullable(),
})

/** «Запрос отправлен» for the text: who answers (the author of the hot task, named only when the asker sees that task). */
export function hotRequestSentText(kit: Kit, dir: Directory, asked: HotRequestDto): string {
  const holder = dir.tasks.find((candidate) => candidate.id === asked.holderTaskId)
  const answers = holder
    ? `${kit.nameOf(dir, holder.authorId)}, постановщик горящей задачи «${asked.holderTaskTitle}»`
    : `постановщик горящей задачи «${asked.holderTaskTitle}»`
  return `Запрос «Горит» по задаче «${asked.taskTitle}» отправлен (id запроса ${asked.id}): ответит ${answers}. Пока ждём ответа, приоритет задачи прежний.`
}

export function toHotRequestOut(kit: Kit, dir: Directory, request: HotRequestDto) {
  return {
    id: request.id,
    task_id: request.taskId,
    task_title: request.taskTitle,
    holder_task_id: request.holderTaskId,
    holder_task_title: request.holderTaskTitle,
    requested_by: kit.nameOf(dir, request.requestedBy),
    comment: request.comment,
    state: request.state,
    created_at: request.createdAt,
    decided_by: request.decidedBy ? kit.nameOf(dir, request.decidedBy) : null,
    decision_comment: request.decisionComment,
  }
}

/** The responsible's other open hot task among those the actor sees (to name it in the answer). */
export function hotHolder(dir: Directory, responsibleId: string, exceptTaskId: string): Task | undefined {
  return dir.tasks.find(
    (task) =>
      responsibleIdsOf(task).includes(responsibleId) && task.priority === 'hot' && task.status !== 'done' && task.declinedAt === null && task.id !== exceptTaskId,
  )
}
