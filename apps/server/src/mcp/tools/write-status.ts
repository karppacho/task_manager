import { responsibleIdsOf } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { openSubtasks, PING_COOLDOWN_MINUTES, TaskResultComment, type SubtaskRefDto, type Task, type TaskDetailsDto } from '@task-manager/shared/model'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { defineTool, DESTRUCTIVE, fail, IDEMPOTENT, ok, once, requestIdField, taskIdField, taskReplayGuard, TaskOut, WRITE, type Kit } from '../common'
import { taskReceiptText } from './write-review'
import { documentHint, subtasksOpenHint } from './read-task'
import { forbidden, hotLimitFail, moscowClock, ruleBroken } from './write-shared'

/** Where the task stands, for «Задача уже …». */
const standing = (task: Task) =>
  task.status === 'done' ? (task.cancelled ? 'отменена' : 'завершена') : task.status === 'review' ? 'на проверке' : task.status === 'in_progress' ? 'в работе' : 'ждёт принятия'

const actionComment = (about: string) => z.string().trim().min(1).max(2000).describe(about)

/** Accept, complete, reopen, decline, cancel, remind: the actions of a task's life. */
export function registerStatusTools(server: McpServer, kit: Kit): void {
  const { ctx, load, toDto, nameOf, taskUrl, attachUrl, canAttachFiles } = kit
  const { actor, services } = ctx

  /**
   * The task with what this person may do to it. A refusal says why before the service is asked; the service
   * still decides (it checks everything again), so nothing here widens what is allowed.
   */
  const peek = (taskId: string) => services.tasks.details(actor, taskId)

  // ---------- accept ----------

  async function start({ task, allowedActions }: TaskDetailsDto, comment: string | undefined): Promise<CallToolResult> {
    if (task.status !== 'new') {
      return ruleBroken(
        `Задача уже ${standing(task)}: принимать нечего.` +
          (task.status === 'done' ? ' Вернуть завершённую задачу в работу могут постановщик или собственник: change_status с причиной в comment.' : ''),
      )
    }
    const dir = await load()
    if (!allowedActions.start) {
      return forbidden(
        !responsibleIdsOf(task).includes(actor.id)
          ? `Принять задачу может только её ответственный — ${nameOf(dir, task.responsibleId)}.`
          : 'Вы отказались от этой задачи: теперь её судьбу решает постановщик.',
      )
    }
    const next = await services.tasks.transition(actor, task.id, { to: 'in_progress', comment })
    return ok(`Задача «${next.title}» взята в работу.\n${taskReceiptText(toDto(dir, next))}`, { task: toDto(dir, next) })
  }

  // ---------- complete ----------

  async function complete(
    { task, allowedActions, checklist }: TaskDetailsDto,
    comment: string | undefined,
    withSubtasks: boolean,
    resultComment: string | undefined,
  ): Promise<CallToolResult> {
    if (task.status === 'done') return ruleBroken(`Задача уже ${standing(task)}.`)
    if (task.status === 'review') return ruleBroken('Результат уже на проверке: get_task покажет submission_event_id для accept_task_result или return_task_result. Решает только постановщик либо собственник.')
    if (!allowedActions.complete) {
      return forbidden('Сдать результат может только ответственный по задаче, пока он не отказался от неё.')
    }
    const dir = await load()
    try {
      const receipt = await services.tasks.submitResult(actor, task.id, { resultComment, comment, ...(withSubtasks ? { withSubtasks: true as const } : {}) })
      const next = receipt.task
      const ticked = checklist.filter((item) => !item.done).length
      return ok(
        (next.status === 'review' ? `Результат задачи «${next.title}» сдан на проверку.` : `Задача «${next.title}» завершена.`) +
          (ticked > 0 ? ` Отмечены пункты чек-листа (${ticked}).` : '') +
          ` submission_event_id=${receipt.submissionEventId}.\n${taskReceiptText(toDto(dir, next))}`,
        { task: toDto(dir, next), submission_event_id: receipt.submissionEventId },
      )
    } catch (error) {
      if (error instanceof ApiHttpError && error.body.error === 'subtasks_open') {
        const refs: SubtaskRefDto[] = error.body.subtasks ?? []
        const lines = refs.map((sub) => ({ id: sub.id, title: sub.title, responsible: sub.responsibleName }))
        const details = { subtasks: refs.map((sub) => ({ id: sub.id, title: sub.title, responsible: sub.responsibleName })) }
        return ruleBroken(subtasksOpenHint(lines, false, nameOf(dir, task.authorId)), 'subtasks_open', { field: 'with_subtasks', details })
      }
      if (error instanceof ApiHttpError && error.body.error === 'document_required') {
        return ruleBroken(
          `У задачи обязателен документ, а файла нет — завершить нельзя. ${documentHint(attachUrl(task.id), canAttachFiles)} Когда файл приложен, завершите задачу.`,
          'document_required',
          { details: { url: taskUrl(task.id), attach_url: attachUrl(task.id) } },
        )
      }
      if (error instanceof ApiHttpError && error.body.error === 'result_required') {
        return ruleBroken('Для сдачи нужен свежий result_comment не короче 10 символов после trim. comment с причиной не заменяет результат.', 'result_required', { field: 'result_comment' })
      }
      throw error
    }
  }

  // ---------- reopen ----------

  async function reopen({ task, allowedActions }: TaskDetailsDto, comment: string | undefined): Promise<CallToolResult> {
    if (!allowedActions.reopen) {
      return forbidden('Вернуть завершённую задачу в работу могут только её постановщик или собственник.')
    }
    const dir = await load()
    try {
      const next = await services.tasks.transition(actor, task.id, { to: 'in_progress', comment })
      return ok(`Задача «${next.title}» возвращена в работу, причина записана в историю.\n${taskReceiptText(toDto(dir, next))}`, { task: toDto(dir, next) })
    } catch (error) {
      if (error instanceof ApiHttpError && error.body.error === 'comment_required') {
        return ruleBroken(
          'Чтобы вернуть завершённую задачу в работу, нужна причина. Если пользователь её не назвал — спросите, затем повторите вызов, передав её в comment.',
          'comment_required',
          { field: 'comment' },
        )
      }
      if (error instanceof ApiHttpError && error.body.error === 'hot_limit') {
        return hotLimitFail(kit, dir, error, { responsible: nameOf(dir, task.responsibleId), field: 'status', exists: true, reopen: true })
      }
      throw error
    }
  }

  defineTool(
    server,
    kit,
    'change_status',
    {
      title: 'Сменить статус задачи',
      strictInput: true,
      description:
        'Меняет статус задачи. in_progress: принять задачу, которая ждёт принятия (только ответственный; то же делает accept_task), ' +
        'или вернуть завершённую в работу (только постановщик или собственник; причина в comment обязательна). ' +
        'done: сдать результат (только ответственный). Чужая задача перейдёт в review «На проверке»; собственная задача завершится сразу. Этот вызов не принимает результат на проверке. ' +
        'Если обязателен документ и файла нет, ответ даст attach_url. Свежий результат передавайте в result_comment (если обязателен — минимум 10 символов после trim), отдельно от comment. ' +
        'При сдаче неотмеченные пункты чек-листа отмечаются выполненными сами. ' +
        'Сначала завершите с проверкой либо отмените каждую подзадачу. Параметр with_subtasks=true сохранён для совместимости и не обходит это правило; массовое завершение подзадач запрещено. ' +
        'comment сохраняется в истории задачи: отдельно add_comment не нужен; к обычному принятию комментарий не спрашивай. ' +
        'Отменить задачу — cancel_task, отказаться от неё — decline_task.',
      input: {
        task_id: taskIdField,
        result_comment: TaskResultComment.optional().describe('Свежий результат этой сдачи, только со status=done; comment — отдельная причина действия'),
        request_id: requestIdField,
        status: z.enum(['in_progress', 'done']).describe('in_progress — принять или вернуть завершённую в работу, done — сдать результат (чужая задача перейдёт на проверку)'),
        comment: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .optional()
          .describe('Комментарий к действию; обязателен только при возврате завершённой задачи в работу (причина)'),
        with_subtasks: z
          .boolean()
          .optional()
          .describe('Параметр совместимости. Не закрывает подзадачи: каждая должна быть завершена с проверкой либо отменена отдельно'),
      },
      output: { task: TaskOut, submission_event_id: z.uuid().optional() },
      annotations: IDEMPOTENT,
    },
    ({ task_id, status, comment, with_subtasks, result_comment, request_id }) => once(kit, 'change_status', request_id, async () => {
      if (status !== 'done' && result_comment !== undefined) return fail('result_comment передают только при сдаче (status=done).', { code: 'validation', category: 'validation', field: 'result_comment' })
      const details = await peek(task_id)
      if (status === 'done') return complete(details, comment, with_subtasks === true, result_comment)
      return details.task.status === 'done' ? reopen(details, comment) : start(details, comment)
    }, { checkReplay: taskReplayGuard(kit) }),
  )

  defineTool(
    server,
    kit,
    'accept_task',
    {
      title: 'Взять задачу в работу',
      strictInput: true,
      description:
        'Ответственный принимает задачу, которая ждёт принятия («Ожидает принятия» → «В работе»): «беру в работу», «принимаю». ' +
        'Только ответственный. Комментарий не нужен — не спрашивай его. Этот инструмент не принимает сданный результат: для проверки — accept_task_result.',
      input: { task_id: taskIdField, comment: actionComment('Комментарий к принятию, только если пользователь сам его назвал').optional(), request_id: requestIdField },
      output: { task: TaskOut },
      annotations: IDEMPOTENT,
    },
    ({ task_id, comment, request_id }) => once(kit, 'accept_task', request_id, async () => start(await peek(task_id), comment), { checkReplay: taskReplayGuard(kit) }),
  )

  // ---------- decline ----------

  defineTool(
    server,
    kit,
    'decline_task',
    {
      title: 'Отказаться от задачи',
      description:
        'Ответственный отказывается от задачи, которая ждёт принятия, и возвращает её постановщику. Причина обязательна: если пользователь её не назвал — спроси. ' +
        'Нельзя отказаться от задачи, которую пользователь поставил сам себе (её завершают или отменяют через cancel_task), от уже принятой задачи и не будучи ответственным. ' +
        'После отказа постановщик переназначит задачу, перенесёт срок или отменит её.',
      input: { task_id: taskIdField, comment: actionComment('Причина отказа, названная пользователем') },
      output: { task: TaskOut },
      annotations: DESTRUCTIVE,
    },
    async ({ task_id, comment }) => {
      const { task, allowedActions } = await peek(task_id)
      const dir = await load()
      if (!allowedActions.decline) {
        if (!responsibleIdsOf(task).includes(actor.id)) return forbidden(`Отказаться может только ответственный по задаче — ${nameOf(dir, task.responsibleId)}.`)
        if (task.authorId === actor.id) {
          return forbidden('Отказаться от задачи, которую вы поставили сами себе, нельзя: завершите её (change_status) или отмените (cancel_task).')
        }
        if (task.declinedAt !== null) return ruleBroken('Вы уже отказались от этой задачи: теперь её судьбу решает постановщик.')
        return ruleBroken(`Отказаться можно только пока задача ждёт принятия, а сейчас она ${standing(task)}.`)
      }
      const next = await services.tasks.decline(actor, task.id, { comment })
      return ok(`Отказ записан: «${next.title}» возвращена постановщику (${nameOf(dir, next.authorId)}).`, { task: toDto(dir, next) })
    },
  )

  // ---------- cancel ----------

  defineTool(
    server,
    kit,
    'cancel_task',
    {
      title: 'Отменить задачу',
      description:
        'Отменяет задачу как ненужную: она закрывается со статусом «Завершена» и пометкой «отменена». Могут постановщик, собственник и сотрудник с правом менять чужие задачи; причина обязательна — если пользователь её не назвал, спроси. ' +
        'Ответственный отменить не может: он завершает задачу или отказывается от неё (decline_task). Отменённую задачу можно вернуть в работу через change_status. ' +
        'Открытые подзадачи отменяются вместе с ней без вопроса — скажи об этом пользователю.',
      input: { task_id: taskIdField, comment: actionComment('Причина отмены, названная пользователем') },
      output: { task: TaskOut },
      annotations: DESTRUCTIVE,
    },
    async ({ task_id, comment }) => {
      const { task, allowedActions } = await peek(task_id)
      if (task.status === 'done') return ruleBroken(`Задача уже ${standing(task)}: отменять нечего.`)
      if (!allowedActions.cancel) {
        return forbidden(
          'Отменить задачу могут только постановщик, собственник и сотрудник с правом менять чужие задачи. Ответственный завершает задачу или отказывается от неё (decline_task, пока она ждёт принятия).',
        )
      }
      const dir = await load()
      const open = openSubtasks((await peek(task.id)).subtasks).length
      const next = await services.tasks.transition(actor, task.id, { to: 'done', cancelled: true, comment })
      return ok(
        `Задача «${next.title}» отменена, причина записана в историю.${open > 0 ? ` Открытые подзадачи (${open}) отменены вместе с ней.` : ''}`,
        { task: toDto(dir, next) },
      )
    },
  )

  // ---------- remind ----------

  defineTool(
    server,
    kit,
    'remind_task',
    {
      title: 'Напомнить о задаче',
      description:
        'Напоминает ответственному о задаче: он сразу получает уведомление. Себе напомнить нельзя, в том числе постановщику, собственнику и администратору, если он сам ответственный. ' +
        'Могут постановщик, собственник и сотрудник с правом менять чужие задачи (администраторы его имеют); нельзя, если задача завершена или ответственный отказался от неё. ' +
        `Не чаще раза в ${PING_COOLDOWN_MINUTES} минут по задаче: в ответе next_allowed_at — когда можно напомнить снова.`,
      input: { task_id: taskIdField },
      output: { task: TaskOut, next_allowed_at: z.string().describe('ISO-время, раньше которого напомнить снова нельзя') },
      annotations: WRITE,
    },
    async ({ task_id }) => {
      const { task, allowedActions } = await peek(task_id)
      if (!allowedActions.ping) {
        if (task.status === 'done') return ruleBroken(`Задача уже ${standing(task)}: напоминать нечего.`)
        if (task.declinedAt !== null) {
          return ruleBroken('Ответственный отказался от задачи, напоминать некому: решите, что с ней делать (переназначить, перенести срок или отменить).')
        }
        if (responsibleIdsOf(task).includes(actor.id)) return forbidden('Напоминание получает ответственный: себе напомнить нельзя.')
        return forbidden('Напомнить могут только постановщик, собственник и сотрудник с правом менять чужие задачи (администраторы его имеют).')
      }
      const dir = await load()
      try {
        await services.tasks.ping(actor, task.id)
      } catch (error) {
        if (error instanceof ApiHttpError && error.status === 409 && error.body.retryAfterMs !== undefined) {
          const again = new Date(ctx.now().getTime() + error.body.retryAfterMs)
          // The web app's code stays «conflict»; the category tells the assistant to wait, not to ask the person.
          return fail(`Уже напоминали, снова можно в ${moscowClock(again)}.`, {
            code: 'conflict',
            category: 'rate_limit',
            retry_after_ms: error.body.retryAfterMs,
            details: { next_allowed_at: again.toISOString() },
          })
        }
        throw error
      }
      const next = new Date(ctx.now().getTime() + PING_COOLDOWN_MINUTES * 60_000)
      return ok(`Напоминание отправлено ответственному — ${nameOf(dir, task.responsibleId)}. Снова напомнить можно в ${moscowClock(next)} (по Москве).`, {
        task: toDto(dir, task),
        next_allowed_at: next.toISOString(),
      })
    },
  )
}
