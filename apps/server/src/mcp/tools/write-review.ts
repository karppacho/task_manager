import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { TaskResultComment } from '@task-manager/shared/model'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { defineTool, fail, IDEMPOTENT, ok, once, requestIdField, taskIdField, taskReplayGuard, TaskOut, WRITE, type Kit } from '../common'
import { documentHint } from './read-task'

/** Preserve the exact public payload for clients which read only content.text. */
export const taskReceiptText = (task: unknown) => `Данные задачи: ${JSON.stringify(task)}`

const submissionId = z.uuid().describe('submission_event_id показанной сдачи из get_task.current_submission. У пользователя не спрашивать; после конфликта не подменять новой сдачей без нового решения')

export function registerReviewTools(server: McpServer, kit: Kit): void {
  const { ctx, load, toDto, nameOf } = kit
  const { actor, services } = ctx

  defineTool(server, kit, 'submit_task_result', {
    title: 'Сдать результат задачи',
    description: 'Только текущий ответственный сдаёт общую задачу за всех исполнителей из new/in_progress. Чужая постановка → review, своя → done даже с соисполнителями. result_comment — свежий результат этой сдачи (если обязателен, минимум 10 символов после trim; максимум 10000). Не копируйте старый результат. comment — отдельный комментарий действия. Сначала завершите с проверкой или отмените подзадачи; обязательный документ сохранён. Ответ содержит ID именно этой сдачи. Повтор после обрыва — тот же request_id.',
    strictInput: true,
    input: { task_id: taskIdField, result_comment: TaskResultComment.optional(), comment: z.string().trim().min(1).max(2000).optional(), request_id: requestIdField },
    output: { task: TaskOut, submission_event_id: z.uuid() }, annotations: WRITE,
  }, ({ task_id, result_comment, comment, request_id }) => once(kit, 'submit_task_result', request_id, async () => {
    const dir = await load()
    try {
      const receipt = await services.tasks.submitResult(actor, task_id, { resultComment: result_comment, comment })
      const task = toDto(dir, receipt.task)
      return ok(`Результат ${task.status === 'review' ? 'сдан на проверку' : 'сдан, собственная задача завершена'}. submission_event_id=${receipt.submissionEventId}.\n${taskReceiptText(task)}`,
        { task, submission_event_id: receipt.submissionEventId })
    } catch (error) {
      if (error instanceof ApiHttpError && error.body.error === 'document_required') {
        return fail(`Для сдачи нужен документ. ${documentHint(kit.attachUrl(task_id), kit.canAttachFiles)}`, {
          code: 'document_required', category: 'rule', details: { attach_url: kit.attachUrl(task_id) },
        })
      }
      if (error instanceof ApiHttpError && error.body.error === 'result_required') {
        return fail('Для этой сдачи нужен свежий result_comment: минимум 10 символов после trim. comment с причиной не заменяет результат.', { code: 'result_required', category: 'rule', field: 'result_comment' })
      }
      if (error instanceof ApiHttpError && error.body.error === 'subtasks_open') {
        return fail(`Сначала завершите с проверкой либо отмените каждую подзадачу. with_subtasks не обходит это правило.\n${JSON.stringify(error.body.subtasks ?? [])}`, {
          code: 'subtasks_open', category: 'rule', details: { subtasks: error.body.subtasks ?? [] },
        })
      }
      throw error
    }
  }, { checkReplay: taskReplayGuard(kit) }))

  for (const action of ['accept', 'return'] as const) {
    const tool = action === 'accept' ? 'accept_task_result' : 'return_task_result'
    const spec = {
      title: action === 'accept' ? 'Принять сданный результат' : 'Вернуть результат на доработку',
      description: `${action === 'accept' ? 'Принимает результат: review → done' : 'Возвращает результат: review → in_progress, без переноса срока; причина comment обязательна (1–10000 символов после trim)'}. Только фактический постановщик или собственник; администратор и право редактирования сами по себе недостаточны. submission_event_id обязателен из показанной пользователю сдачи get_task.current_submission; не спрашивайте технический ID у пользователя. При устаревшей сдаче конфликт: заново get_task и новое решение пользователя, без автоматической проверки другой сдачи. accept_task означает только взять задачу в работу. Повтор после обрыва — тот же request_id.`,
      strictInput: true,
      output: { task: TaskOut, submission_event_id: z.uuid() }, annotations: IDEMPOTENT,
    }
    const run = (args: { task_id: string; submission_event_id: string; comment?: string; request_id?: string }) => once(kit, tool, args.request_id, async () => {
      const dir = await load()
      try {
        const next = await services.tasks.review(actor, args.task_id, action === 'accept'
          ? { action, submissionEventId: args.submission_event_id }
          : { action, submissionEventId: args.submission_event_id, comment: args.comment! })
        const task = toDto(dir, next)
        return ok(`Сдача submission_event_id=${args.submission_event_id} ${action === 'accept' ? 'принята' : `возвращена на доработку. Причина: ${args.comment}`}.\n${taskReceiptText(task)}`,
          { task, submission_event_id: args.submission_event_id })
      } catch (error) {
        if (error instanceof ApiHttpError && error.status === 409) return fail('Эта сдача уже рассмотрена или заменена. Вызовите get_task, покажите актуальные результат и submission_event_id пользователю и получите новое решение. Не принимайте другую сдачу автоматически.', { code: 'conflict', category: 'conflict' })
        throw error
      }
    }, { checkReplay: taskReplayGuard(kit) })
    const input = { task_id: taskIdField, submission_event_id: submissionId, request_id: requestIdField }
    if (action === 'accept') defineTool(server, kit, tool, { ...spec, input }, run)
    else defineTool(server, kit, tool, { ...spec, input: { ...input, comment: z.string().trim().min(1).max(10000) } }, run)
  }

  defineTool(server, kit, 'set_task_observers', {
    title: 'Изменить наблюдателей задачи',
    description: 'Заменяет полный список наблюдателей (observers=[] убирает всех). Сначала получите текущий список get_task, сохраните тех, кого пользователь не просил убрать. Наблюдатели читают задачу и обсуждают её, не становятся исполнителями. Управляет только фактический постановщик или собственник; добавлять можно активных сотрудников своей разрешённой области назначения. На review доступно, на done запрещено. Имена или ID из ответов инструментов; у пользователя ID не спрашивать. Повтор после обрыва — прежний request_id.',
    strictInput: true,
    input: { task_id: taskIdField, observers: z.array(z.string().trim().min(1)).max(20),
      expected_updated_at: z.iso.datetime({ offset: true }).optional(), request_id: requestIdField },
    output: { task: TaskOut }, annotations: IDEMPOTENT,
  }, ({ task_id, observers, expected_updated_at, request_id }) => once(kit, 'set_task_observers', request_id, async () => {
    // Resolve only identities here. Assignment and fresh authority are checked in the shared service transaction.
    const details = await services.tasks.details(actor, task_id)
    const dir = await load()
    const pool = [...dir.byId.values()].filter(user => !user.disabled || details.task.observerIds.includes(user.id))
    const userIds: string[] = []
    for (const observer of observers) {
      const found = kit.resolve(dir, observer, pool, 'нельзя выбрать наблюдателем этой задачи', 'observers')
      if ('error' in found) return found.error
      if (!userIds.includes(found.user.id)) userIds.push(found.user.id)
    }
    const next = await services.tasks.setObservers(actor, task_id, { userIds }, expected_updated_at ? { expectedUpdatedAt: expected_updated_at } : undefined)
    const task = toDto(dir, next)
    return ok(`Наблюдатели: ${userIds.map(id => `${nameOf(dir, id)} (id ${id})`).join(', ') || 'нет'}.\n${taskReceiptText(task)}`, { task })
  }, { checkReplay: taskReplayGuard(kit) }))
}
