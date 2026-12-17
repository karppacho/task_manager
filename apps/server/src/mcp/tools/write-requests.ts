import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { defineTool, fail, IDEMPOTENT, ok, taskIdField, TaskOut, WRITE, type Kit } from '../common'
import { DueWarningOut, dueWarning, dueWarningText, forbidden, HotRequestOut, hotRequestSentText, notFound, ruleBroken, toHotRequestOut } from './write-shared'

const optionalComment = (about: string) => z.string().trim().min(1).max(1000).optional().describe(about)

/** Answers to the requests of other people (a due date to move, «Горит» to give way) and the asker's own side of them. */
export function registerRequestTools(server: McpServer, kit: Kit): void {
  const { ctx, load, toDto, describe, nameOf, dueText } = kit
  const { actor, services } = ctx

  const peek = (taskId: string) => services.tasks.details(actor, taskId)

  // ---------- a due date to move ----------

  defineTool(
    server,
    kit,
    'decide_due_request',
    {
      title: 'Решить запрос на перенос срока',
      description:
        'Решает запрос ответственного на перенос срока задачи: approve=true — перенести срок, approve=false — оставить как есть. ' +
        'Решает постановщик задачи, собственник или сотрудник с правом менять чужие задачи как собственник. Запрос ищется по task_id (id запроса не нужен); запрос виден в get_task. ' +
        'Комментарий — только если пользователь сам его назвал.',
      input: {
        task_id: taskIdField,
        approve: z.boolean().describe('true — перенести срок, false — отклонить запрос'),
        comment: optionalComment('Комментарий к решению (до 1000 символов)'),
      },
      output: { task: TaskOut, approved: z.boolean(), due_warning: DueWarningOut.nullable() },
      annotations: IDEMPOTENT,
    },
    async ({ task_id, approve, comment }) => {
      const { task, pendingDueRequest, allowedActions } = await peek(task_id)
      if (!pendingDueRequest) return notFound('Нет запроса на перенос, ждущего решения.')
      if (!allowedActions.decideDueRequest) {
        return forbidden('Перенос срока решает постановщик задачи, собственник или сотрудник с правом менять чужие задачи как собственник.')
      }
      const dir = await load()
      const decided = await services.tasks.decideDueRequest(actor, pendingDueRequest.id, { approve, comment })
      const moved = approve && pendingDueRequest.newDueDate !== task.dueDate
      const warning = moved ? dueWarning(decided.task.dueDate) : null
      const text = approve
        ? `Перенос срока одобрен: теперь срок ${dueText(decided.task)}.`
        : `Перенос срока отклонён: срок остаётся ${dueText(decided.task)}.`
      return ok(`${text}${warning ? ` ${dueWarningText(warning)}` : ''}\n${describe(dir, decided.task)}`, {
        task: toDto(dir, decided.task),
        approved: approve,
        due_warning: warning,
      })
    },
  )

  // ---------- «Горит» ----------

  defineTool(
    server,
    kit,
    'request_hot',
    {
      title: 'Попросить «Горит»',
      description:
        'Просит «Горит» для задачи пользователя, когда у её ответственного уже горит задача другого постановщика (update_task с priority=hot вернул hot_limit, заменить её сразу нельзя). ' +
        'Запрос уходит постановщику горящей задачи: он уступает или оставляет свою. Пока ждём ответа, приоритет задачи не меняется. ' +
        'Если горящую задачу поставил сам пользователь, он собственник или у него есть право на «Горит» (и он видит ту задачу), запрос не нужен: update_task с priority=hot и replace_hot=true. ' +
        'Для новой задачи отдельный запрос не нужен: create_task с priority=hot и ask_hot=true делает всё одним вызовом. ' +
        'Делает постановщик задачи, собственник или сотрудник с правом на «Горит». Комментарий — только если пользователь сам его назвал.',
      input: {
        task_id: taskIdField.describe('Задача пользователя, которой нужен «Горит» (id из list_tasks; у пользователя не спрашивать)'),
        comment: optionalComment('Зачем нужен «Горит» (до 1000 символов); виден тому, кто решает'),
      },
      output: { request: HotRequestOut, task: TaskOut },
      annotations: WRITE,
    },
    async ({ task_id, comment }) => {
      const { task, allowedActions } = await peek(task_id)
      if (task.status === 'done') return ruleBroken('Задача завершена: «Горит» просить незачем.', 'invalid_transition')
      if (task.priority === 'hot') return ruleBroken('Задача уже горит.', 'validation')
      if (!allowedActions.setHot) return forbidden('«Горит» просит постановщик задачи, собственник или сотрудник с правом на «Горит».')
      const dir = await load()
      let asked
      try {
        asked = await services.tasks.requestHot(actor, task.id, { comment })
      } catch (error) {
        if (error instanceof ApiHttpError && error.status === 400) {
          return ruleBroken(
            `${error.body.message ?? 'Запрос не нужен.'} Если «Горит» можно поставить без запроса — update_task с priority=hot (и replace_hot=true, когда у ответственного уже горит другая задача).`,
            error.body.error,
          )
        }
        throw error
      }
      return ok(hotRequestSentText(kit, dir, asked), { request: toHotRequestOut(kit, dir, asked), task: toDto(dir, task) })
    },
  )

  defineTool(
    server,
    kit,
    'cancel_hot_request',
    {
      title: 'Отозвать запрос «Горит»',
      description:
        'Отзывает запрос «Горит», который пользователь отправил по своей задаче (request_hot). Запрос ищется по task_id (задача, по которой просили); id запроса не нужен.',
      input: { task_id: taskIdField.describe('Задача, по которой пользователь просил «Горит» (id из list_tasks)') },
      output: { task: TaskOut, request_id: z.string().describe('Отозванный запрос') },
      annotations: IDEMPOTENT,
    },
    async ({ task_id }) => {
      const { task, hotRequests } = await peek(task_id)
      const mine = hotRequests.find((request) => request.state === 'pending' && request.taskId === task.id && request.requestedBy === actor.id)
      if (!mine) return notFound('У вас нет ожидающего запроса «Горит» по этой задаче.')
      const dir = await load()
      await services.tasks.cancelHotRequest(actor, mine.id)
      return ok(`Запрос «Горит» по задаче «${task.title}» отозван.`, { task: toDto(dir, task), request_id: mine.id })
    },
  )

  defineTool(
    server,
    kit,
    'decide_hot_request',
    {
      title: 'Ответить на запрос «Горит»',
      description:
        'Отвечает на запрос «Горит» по горящей задаче пользователя (task_id — горящая задача, по которой просят): ' +
        'approve=true — уступить (эта задача станет «Высокий», а задача просившего — «Горит»), approve=false — оставить свою (просившему отказ, его задача станет «Высокий»). ' +
        'Отвечает постановщик горящей задачи, собственник или сотрудник с правом менять чужие задачи как собственник. Если запросов несколько — покажи пользователю выбор и передай hot_request_id. Комментарий — только если пользователь сам его назвал.',
      input: {
        task_id: taskIdField.describe('Горящая задача, по которой просят «Горит» (id из list_tasks; у пользователя не спрашивать)'),
        approve: z.boolean().describe('true — уступить «Горит», false — оставить свою задачу горящей'),
        comment: optionalComment('Комментарий к ответу (до 1000 символов); получит просивший'),
        hot_request_id: z.string().trim().min(1).optional().describe('Нужен, только если по задаче несколько запросов: id берётся из ответа об ошибке или из get_task'),
      },
      output: { request: HotRequestOut, task: TaskOut },
      annotations: IDEMPOTENT,
    },
    async ({ task_id, approve, comment, hot_request_id }) => {
      const { task, hotRequests } = await peek(task_id)
      const dir = await load()
      const waiting = hotRequests.filter((request) => request.state === 'pending' && request.holderTaskId === task.id)
      const options = waiting.map((request) => ({
        id: request.id,
        task_title: request.taskTitle,
        requested_by: nameOf(dir, request.requestedBy),
        comment: request.comment,
      }))
      if (waiting.length === 0) {
        const ownRequest = hotRequests.find((request) => request.state === 'pending' && request.taskId === task.id)
        return notFound(
          ownRequest
            ? `Эта задача сама просит «Горит»: отвечает постановщик горящей задачи «${ownRequest.holderTaskTitle}». Свой запрос можно отозвать — cancel_hot_request.`
            : 'По этой задаче нет запросов «Горит», ждущих ответа.',
        )
      }
      let request = waiting[0]!
      if (hot_request_id !== undefined) {
        const chosen = waiting.find((candidate) => candidate.id === hot_request_id)
        if (!chosen) {
          return fail('Запрос с таким hot_request_id по этой задаче не найден или уже закрыт.', {
            code: 'not_found',
            category: 'not_found',
            field: 'hot_request_id',
            details: { requests: options },
          })
        }
        request = chosen
      } else if (waiting.length > 1) {
        const list = options
          .map((option) => `«${option.task_title}» (${option.requested_by}${option.comment ? `: ${option.comment}` : ''}; hot_request_id ${option.id})`)
          .join('; ')
        return fail(`По этой задаче несколько запросов «Горит»: ${list}. Спросите у пользователя, чей запрос решать, и передайте hot_request_id.`, {
          code: 'ambiguous_request',
          category: 'validation',
          field: 'hot_request_id',
          details: { requests: options },
        })
      }
      const decided = await services.tasks.decideHotRequest(actor, request.id, { approve, comment })
      const after = (await peek(task.id)).task
      const text = approve
        ? `Уступили: «${decided.holderTaskTitle}» теперь «Высокий», а «${decided.taskTitle}» получает «Горит».`
        : `Оставили свою: «${decided.holderTaskTitle}» продолжает гореть, просившему отказано — «${decided.taskTitle}» теперь «Высокий».`
      return ok(`${text} Просивший получит уведомление.`, { request: toHotRequestOut(kit, dir, decided), task: toDto(dir, after) })
    },
  )
}
