import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  ChecklistText,
  CreateTaskInput,
  DateString,
  MAX_CHECKLIST_ITEMS,
  MAX_SUBTASKS_AT_CREATE,
  PRIORITIES,
  TimeString,
  type HotRequestDto,
  type NewSubtaskInput,
} from '@task-manager/shared/model'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import type { CreatedTasks } from '../../modules/tasks/service'
import { defineTool, fail, ok, once, requestIdField, taskReplayGuard, TaskOut, WRITE, type Kit } from '../common'
import { registerRequestTools } from './write-requests'
import {
  dueWarning,
  dueWarningText,
  DueWarningOut,
  forbidden,
  hotHolder,
  hotLimitFail,
  HotRequestOut,
  hotRequestSentText,
  notFound,
  ruleBroken,
  toHotRequestOut,
} from './write-shared'
import { registerStatusTools } from './write-status'
import { registerUpdateTool } from './write-update'
import { registerReviewTools, taskReceiptText } from './write-review'
import { resolveNewTeam, teamFields } from './task-team'
import { DivisionWriteFields, divisionInput } from './divisions'

const NEVER_INVENT =
  'Никогда не подставляй значение сам: если пользователь его не назвал явно, сначала спроси пользователя.'

/** A subtask made together with its task: what the web form asks per row. The rest is fixed (see NewSubtaskInput). */
const SubtaskIn = z.object({
  ...DivisionWriteFields, ...teamFields,
  title: z.string().trim().min(1).max(200).describe('Краткая формулировка подзадачи (до 200 символов)'),
  responsible: z.string().trim().min(1).describe(`Имя ответственного за подзадачу, названное пользователем, или «я». ${NEVER_INVENT}`),
  due_date: DateString.describe(`Срок подзадачи в формате YYYY-MM-DD, названный пользователем; «к тому же сроку» — срок самой задачи. ${NEVER_INVENT}`),
  due_time: TimeString.optional().describe('Время срока подзадачи HH:MM, только если пользователь его назвал'),
  checklist: z
    .array(ChecklistText)
    .max(MAX_CHECKLIST_ITEMS)
    .optional()
    .describe(`Пункты чек-листа подзадачи по порядку (до ${MAX_CHECKLIST_ITEMS} пунктов, каждый до 500 символов). Только если пользователь их назвал`),
})

/** A created subtask in the answer: the task and whether its due date is a day off. */
const SubtaskOut = TaskOut.extend({ due_warning: DueWarningOut.nullable().describe('Срок подзадачи выпадает на выходной или праздник; иначе null') })

/** A refusal about row `index` (from 0) of `subtasks`: the text says which subtask it is. */
function aboutSubtask(refusal: CallToolResult, index: number): CallToolResult {
  const first = refusal.content[0]
  const text = `Подзадача ${index + 1}: ${first?.type === 'text' ? first.text : ''}`.trim()
  return { ...refusal, content: [{ type: 'text', text }], structuredContent: { ...refusal.structuredContent, message: text } }
}

/**
 * Create, change, accept, complete, return, decline, cancel, remind, move a due date, «Горит»: the actions of the
 * web app, with its rights and rules (everything goes through its services). The tools live in write-*.ts.
 */
export function registerWriteTools(server: McpServer, kit: Kit): void {
  const { ctx, load, resolve, describe, toDto } = kit
  const { actor, services } = ctx

  defineTool(
    server,
    kit,
    'create_task',
    {
      title: 'Создать задачу',
      strictInput: true,
      description:
        'Создаёт задачу. Ответственный и срок обязательны и должны прийти от пользователя: никогда не придумывай их и не подставляй «по умолчанию». ' +
        'Если пользователь не назвал ни ответственного, ни срок — задай один вопрос: «Кому поставить задачу и к какому сроку?»; если не назвал одно — спроси только его. ' +
        '«Мне», «на меня», «себе» — это сам пользователь: передай responsible="я". ' +
        'Несколько ответственных — одна задача: передай всех в responsibles и первого также в responsible. Не заменяй остальных соисполнителями (coexecutors). Видимость не меняй без просьбы пользователя. ' +
        'Если инструмент вернул ошибку про неизвестного или неоднозначного сотрудника — покажи пользователю варианты и спроси, кого назначить. ' +
        'Задачу можно поставить себе или сотруднику своего уровня и ниже, как в самой системе. ' +
        'Время, приоритет, описание, соисполнителей и «нужен документ» не спрашивай, если пользователь о них не говорил. ' +
        'Чтобы создать подзадачу, передай parent_id. Срок на выходной или праздник разрешён: в ответе будет due_warning — скажи об этом пользователю. ' +
        `Подзадачи вместе с задачей — subtasks (до ${MAX_SUBTASKS_AT_CREATE}): у каждой название, ответственный и срок (от пользователя, как и у задачи), по желанию время и чек-лист; ` +
        'приоритет у них «Средний», без соисполнителей и документа (потом — update_task). Всё создаётся одним вызовом, целиком или ничего: ' +
        'если подзадача не проходит, не создаётся ничего (и сама задача), а ошибка называет её номер. Срок подзадачи на выходной тоже разрешён: due_warning стоит и у неё. ' +
        'Вместе с parent_id subtasks не передают: к уже существующей задаче подзадачи добавляют отдельными вызовами с parent_id. ' +
        '«Горит» одним вызовом: priority=hot; если у ответственного уже горит задача другого постановщика и заменить её нельзя, ошибка подскажет ask_hot=true — ' +
        'задача создастся «Высокий» и запрос «Горит» уйдёт сам (hot_request в ответе). ' +
        'Повтор после обрыва связи — с тем же request_id.',
      input: {
        ...DivisionWriteFields, ...teamFields,
        title: z.string().trim().min(1).max(200).describe('Краткая формулировка задачи (до 200 символов)'),
        responsible: z.string().trim().min(1).describe(`Имя ответственного, названное пользователем, или «я». ${NEVER_INVENT}`),
        due_date: DateString.describe(`Срок в формате YYYY-MM-DD, названный пользователем. ${NEVER_INVENT}`),
        due_time: TimeString.optional().describe('Время срока HH:MM, только если пользователь его назвал'),
        priority: z.enum(PRIORITIES).optional().describe('low — низкий, medium — средний (по умолчанию), high — высокий; hot («горит») ставит постановщик задачи, собственник или сотрудник с правом на «Горит»; у сотрудника одна горящая задача'),
        ask_hot: z
          .boolean()
          .optional()
          .describe(
            'Только вместе с priority=hot. true — если у ответственного горит задача другого постановщика и заменить её нельзя, создать задачу «Высокий» и сразу попросить «Горит» у постановщика той задачи. ' +
              'Только после согласия пользователя: запрос увидит другой человек. Не сочетать с replace_hot',
          ),
        hot_comment: z.string().trim().min(1).max(1000).optional().describe('Зачем нужен «Горит» (до 1000 символов); виден тому, кто решает. Только с ask_hot=true и только если пользователь это назвал'),
        description: z.string().max(10000).optional().describe('Подробности, если пользователь их дал (до 10 000 символов)'),
        coexecutors: z.array(z.string().trim().min(1)).max(20).optional().describe('Имена соисполнителей, если пользователь их назвал'),
        parent_id: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            'Только для подзадачи: id родительской задачи из list_tasks (у пользователя не спрашивать). Подзадачи бывают одного уровня; ' +
              'добавляют их постановщик родительской задачи, собственник, сотрудник с правом менять чужие задачи и её ответственный; в завершённую задачу — нельзя',
          ),
        checklist: z
          .array(ChecklistText)
          .max(MAX_CHECKLIST_ITEMS)
          .optional()
          .describe(`Пункты чек-листа сразу при постановке, по порядку (до ${MAX_CHECKLIST_ITEMS} пунктов, каждый до 500 символов); работает и для подзадачи (parent_id). Только если пользователь их назвал`),
        subtasks: z
          .array(SubtaskIn)
          .max(MAX_SUBTASKS_AT_CREATE)
          .optional()
          .describe(
            `Подзадачи, которые создаются вместе с задачей, по порядку (до ${MAX_SUBTASKS_AT_CREATE}). Только если пользователь их назвал; ответственный и срок каждой — от пользователя. ` +
              'Не сочетается с parent_id; приоритет, соисполнителей и «нужен документ» у подзадачи здесь не задают',
          ),
        requires_document: z.boolean().optional().describe('true — задачу нельзя завершить без приложенного файла; только если пользователь попросил'),
        require_result_comment: z.boolean().optional().describe('true — для каждой сдачи нужен свежий результат минимум 10 символов после trim; только если пользователь попросил'),
        replace_hot: z
          .boolean()
          .optional()
          .describe('true — снять «Горит» с одной конфликтующей задачи (она станет «Высокий»). Только при can_replace=true и после согласия пользователя. Разные горящие задачи нескольких сотрудников не заменяются разом.'),
        replace_hot_task_id: z.uuid().optional().describe('При замене «Горит» для нескольких ответственных передай вместе с replace_hot=true именно conflicting_task_id из подтверждённого пользователем отказа. Никогда не подставляй другую задачу.'),
        request_id: requestIdField,
      },
      output: {
        task: TaskOut,
        // Optional: only an answer with subtasks has it (and an answer stored before it was added still fits).
        subtasks: z.array(SubtaskOut).optional().describe('Подзадачи, созданные вместе с задачей, в порядке запроса; ключа нет, если подзадач не было'),
        due_warning: DueWarningOut.nullable().describe('Срок выпадает на выходной или праздник; иначе null'),
        hot_request: HotRequestOut.nullable().describe('Запрос «Горит», отправленный вместе с созданием (ask_hot=true); null — запроса нет или он не прошёл (см. текст ответа)'),
      },
      annotations: WRITE,
    },
    ({ title, responsible, responsibles, visibility, audience_units, audience_offices, audience_office_groups, due_date, due_time, priority, ask_hot, hot_comment, description, coexecutors, parent_id, checklist, subtasks, requires_document, require_result_comment, replace_hot, replace_hot_task_id, request_id, division_scope, division }) =>
      once(kit, 'create_task', request_id, async () => {
        if (ask_hot && priority !== 'hot') {
          return fail('ask_hot работает только вместе с priority=hot.', { code: 'validation', category: 'validation', field: 'ask_hot' })
        }
        if (ask_hot && replace_hot) {
          return fail('ask_hot и replace_hot вместе не передают: «Горит» либо заменяют (replace_hot), либо просят (ask_hot).', { code: 'validation', category: 'validation', field: 'ask_hot' })
        }
        const multiple = (responsibles?.length ?? 1) > 1
        if (Boolean(replace_hot_task_id) !== Boolean(multiple && replace_hot && priority === 'hot')) {
          return fail('Для замены «Горит» у команды передайте replace_hot=true и replace_hot_task_id из подтверждённого конфликта. Для одного ответственного ID не нужен.', {
            code: 'validation', category: 'validation', field: 'replace_hot_task_id',
          })
        }
        if (hot_comment !== undefined && !ask_hot) {
          return fail('hot_comment нужен только вместе с ask_hot=true.', { code: 'validation', category: 'validation', field: 'hot_comment' })
        }
        if (parent_id !== undefined && subtasks !== undefined && subtasks.length > 0) {
          return fail(
            'subtasks вместе с parent_id не передают: у подзадачи не бывает своих подзадач. Чтобы добавить подзадачи к существующей задаче, вызовите create_task с parent_id отдельно для каждой.',
            { code: 'validation', category: 'validation', field: 'subtasks' },
          )
        }
        const dir = await load()
        const pool = dir.active.filter(dir.canAssignTo)
        const team = resolveNewTeam(dir, resolve, pool, { responsible, responsibles, visibility, audience_units, audience_offices, audience_office_groups })
        if ('error' in team) return team.error
        const coexecutorIds: string[] = []
        for (const name of coexecutors ?? []) {
          const other = resolve(dir, name, pool, 'нельзя назначить соисполнителем: задачи ставят себе или сотрудникам своего уровня и ниже', 'coexecutors')
          if ('error' in other) return other.error
          if (!multiple && other.user.id === team.responsibleId) continue
          if (!coexecutorIds.includes(other.user.id)) coexecutorIds.push(other.user.id)
        }
        // The same search for the people of the subtasks; a refusal names the row, its field is subtasks[i].responsible.
        const subtaskRows: NewSubtaskInput[] = []
        for (const [index, row] of (subtasks ?? []).entries()) {
          const assignee = resolveNewTeam(dir, resolve, pool, row, `subtasks[${index}].`)
          if ('error' in assignee) return aboutSubtask(assignee.error, index)
          subtaskRows.push({ ...assignee, title: row.title, dueDate: row.due_date, dueTime: row.due_time, checklist: row.checklist, ...divisionInput(row, dir) })
        }

        if (parent_id !== undefined) {
          let parent
          try {
            parent = await services.tasks.details(actor, parent_id)
          } catch (error) {
            if (error instanceof ApiHttpError && error.status === 404) {
              return notFound('Родительская задача не найдена (или у вас нет к ней доступа): проверьте parent_id.', { field: 'parent_id' })
            }
            throw error
          }
          if (parent.task.parentId !== null) {
            return ruleBroken('Подзадачи бывают только одного уровня: в подзадачу вложить нельзя.', 'validation', { field: 'parent_id' })
          }
          if (parent.task.status === 'done') {
            return ruleBroken('Родительская задача завершена: сначала верните её в работу (change_status).', 'validation', { field: 'parent_id' })
          }
          if (!parent.allowedActions.addSubtask) {
            return forbidden('Подзадачу добавляют постановщик родительской задачи, собственник, сотрудник с правом менять чужие задачи и её ответственный (пока он не отказался от задачи).')
          }
        }

        const input = CreateTaskInput.parse({
          ...team,
          ...divisionInput({ division_scope, division }, dir),
          title,
          dueDate: due_date,
          dueTime: due_time,
          priority,
          description,
          coexecutorIds,
          parentId: parent_id,
          checklist,
          subtasks: subtaskRows.length > 0 ? subtaskRows : undefined,
          requiresDocument: requires_document,
          requireResultComment: require_result_comment,
          replaceHot: replace_hot ? true : undefined,
          replaceHotTaskId: replace_hot_task_id,
        })
        const assigned = team.responsibleIds ?? [team.responsibleId]
        let created: CreatedTasks
        let asking = false
        try {
          created = await services.tasks.createWithSubtasks(actor, input)
        } catch (error) {
          if (!(error instanceof ApiHttpError && error.body.error === 'hot_limit')) throw error
          // «Горит» is taken. Whoever may replace it is asked first (replace_hot); anyone else creates a «Высокий» task and asks.
          if (!ask_hot || error.body.conflictingTaskCanReplace) {
            const busy = assigned.find(id => error.body.conflictingTaskId && hotHolder(dir, id, '')?.id === error.body.conflictingTaskId)
            const name = busy ? kit.nameOf(dir, busy) : assigned.length === 1 ? kit.nameOf(dir, team.responsibleId) : 'один из выбранных сотрудников'
            return hotLimitFail(kit, dir, error, { responsible: name, field: 'priority', exists: false, confirmHolder: multiple })
          }
          // The first attempt left nothing behind (one transaction), subtasks included: they are made now.
          created = await services.tasks.createWithSubtasks(actor, { ...input, priority: 'high' })
          asking = true
        }
        const { task, subtasks: madeSubtasks } = created

        // The request is a second step, as in the web app. Whatever comes of it the task exists, so the answer is a success:
        // an error here would free the request_id and a repeat would make a second task.
        let hotRequest: HotRequestDto | null = null
        let hotNote = ''
        if (asking) {
          try {
            hotRequest = await services.tasks.requestHot(actor, task.id, { comment: hot_comment })
            hotNote = hotRequestSentText(kit, dir, hotRequest)
          } catch (error) {
            if (!(error instanceof ApiHttpError)) ctx.logError(error)
            const why = error instanceof ApiHttpError ? (error.body.message ?? 'Запрос не прошёл.') : 'Запрос не отправился из-за внутренней ошибки.'
            hotNote = `Запрос «Горит» не отправлен: ${why} Задача уже создана с приоритетом «Высокий» (второй раз её не создавайте); «Горит» можно поставить или попросить позже: update_task priority=hot или request_hot.`
          }
        }
        const warning = dueWarning(task.dueDate)
        // The ids of the subtasks stand in the text: claude.ai reads nothing else.
        const subtaskLines = madeSubtasks.map((sub, index) => {
          const items = sub.checklist.total > 0 ? `, пунктов чек-листа: ${sub.checklist.total}` : ''
          return `${index + 1}. ${describe(dir, sub)}${items}`
        })
        const subtaskWarnings = madeSubtasks.map((sub) => dueWarning(sub.dueDate))
        const lines = [
          `${task.parentId ? 'Подзадача создана' : 'Задача создана'}: ${describe(dir, task)}`,
          `Ссылка: ${kit.taskUrl(task.id)}`,
          taskReceiptText(toDto(dir, task)),
          madeSubtasks.length > 0 ? `Подзадачи созданы вместе с задачей (${madeSubtasks.length}):\n${subtaskLines.join('\n')}` : '',
          created.replacedHotTitle ? `Горящая задача «${created.replacedHotTitle}» теперь «Высокий».` : '',
          hotNote,
          warning ? dueWarningText(warning) : '',
          ...subtaskWarnings.map((w, index) => (w ? `Подзадача ${index + 1}: ${dueWarningText(w)}` : '')),
        ].filter(Boolean)
        return ok(lines.join('\n'), {
          task: toDto(dir, task),
          ...(madeSubtasks.length > 0 ? { subtasks: madeSubtasks.map((sub, index) => ({ ...toDto(dir, sub), due_warning: subtaskWarnings[index] ?? null })) } : {}),
          due_warning: warning,
          hot_request: hotRequest && toHotRequestOut(kit, dir, hotRequest),
        })
      }, { checkReplay: taskReplayGuard(kit) }),
  )

  registerUpdateTool(server, kit)
  registerStatusTools(server, kit)
  registerReviewTools(server, kit)
  registerRequestTools(server, kit)
}
