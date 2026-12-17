import { teamFields, teamInput } from './task-team'
import { responsibleIdsOf } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { DateString, PRIORITIES, TimeString, UpdateTaskInput, type Actor, type Task, type TaskDetailsDto } from '@task-manager/shared/model'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { defineTool, fail, fullName, IDEMPOTENT, ok, once, requestIdField, taskIdField, taskReplayGuard, TaskOut, type Directory, type Kit } from '../common'
import { taskReceiptText } from './write-review'
import { DueWarningOut, dueWarning, dueWarningText, forbidden, hotHolder, hotLimitFail, refusal, sameInstant, staleTask } from './write-shared'
import { DivisionWriteFields, divisionInput } from './divisions'

const ASSIGN_PURPOSE = 'нельзя назначить: задачи ставят себе или сотрудникам своего уровня и ниже'
const COEXECUTOR_PURPOSE = 'нельзя назначить соисполнителем: задачи ставят себе или сотрудникам своего уровня и ниже'

/** The fields update_task can change, in the order the answer lists them. */
const LABELS = {
  team: 'аудитория и состав ответственных',
  division: 'подразделение задачи',
  title: 'название',
  description: 'описание',
  due_date: 'срок',
  due_time: 'время срока',
  responsible: 'ответственный',
  priority: 'приоритет',
  requires_document: 'требование документа',
  require_result_comment: 'требование результата',
  coexecutors: 'соисполнители',
} as const
type Field = keyof typeof LABELS
const FIELDS = Object.keys(LABELS) as Field[]
type Wanted = Record<Field, boolean>

/** How a change of the due date goes: written by the author or the owner, asked for by the responsible, or not possible. */
type DueRoute = 'none' | 'direct' | 'request' | 'refused'

interface People {
  /** The responsible after the change: the same person when nobody new was named. */
  responsibleId: string
  addIds: string[]
  removeIds: string[]
  /** Coexecutors as they should be in the end. */
  nextCoexecutors: string[]
  /** Worth telling, not errors («уже соисполнитель»). */
  notes: string[]
}

/** The people named in the arguments: the new responsible, and who to add to the coexecutors or take off them. */
function pickPeople(
  kit: Kit,
  dir: Directory,
  before: Task,
  named: { responsible?: string; add?: string[]; remove?: string[] },
): { people: People } | { error: CallToolResult } {
  const assignable = dir.active.filter(dir.canAssignTo)
  const notes: string[] = []
  let responsibleId = before.responsibleId
  if (named.responsible !== undefined) {
    const found = kit.resolve(dir, named.responsible, assignable, ASSIGN_PURPOSE)
    if ('error' in found) return { error: found.error }
    responsibleId = found.user.id
  }

  const current = before.coexecutorIds
  const addIds: string[] = []
  for (const name of named.add ?? []) {
    const found = kit.resolve(dir, name, assignable, COEXECUTOR_PURPOSE, 'coexecutors_add')
    if ('error' in found) return { error: found.error }
    if (found.user.id === responsibleId) {
      return {
        error: fail(`${fullName(found.user)} — ответственный по этой задаче, соисполнителем быть не может.`, {
          code: 'validation',
          category: 'rule',
          field: 'coexecutors_add',
        }),
      }
    }
    if (current.includes(found.user.id)) notes.push(`${fullName(found.user)} уже соисполнитель.`)
    else if (!addIds.includes(found.user.id)) addIds.push(found.user.id)
  }

  // Only the people on the task are candidates to take off (a disabled one included): a short, clear choice.
  const members = current.flatMap((id) => dir.byId.get(id) ?? [])
  const removeIds: string[] = []
  for (const name of named.remove ?? []) {
    const found = kit.resolve(dir, name, members, 'не соисполнитель этой задачи', 'coexecutors_remove')
    if ('error' in found) {
      // Someone who exists but is not on the task: nothing to take off.
      if (found.error.structuredContent?.code !== 'not_allowed_person') return { error: found.error }
      notes.push(`«${name}» не был соисполнителем.`)
      continue
    }
    if (!removeIds.includes(found.user.id)) removeIds.push(found.user.id)
  }

  const nextCoexecutors = [...current.filter((id) => !removeIds.includes(id) && id !== responsibleId), ...addIds]
  return { people: { responsibleId, addIds, removeIds, nextCoexecutors, notes } }
}

function dueRoute(wanted: Wanted, allowed: TaskDetailsDto['allowedActions']): DueRoute {
  if (!wanted.due_date && !wanted.due_time) return 'none'
  if (allowed.changeDue) return 'direct'
  return allowed.requestDueChange ? 'request' : 'refused'
}

/**
 * What of the changes asked for the person may not do (nothing is written yet, so nothing is half done), or null.
 * The services check all of it again; this is only to say why in plain words.
 */
function refuseUnallowed(actor: Actor, details: TaskDetailsDto, wanted: Wanted, route: DueRoute, reason: string | undefined): CallToolResult | null {
  const { task, allowedActions: allowed } = details
  if (task.status === 'done') {
    return forbidden(
      'Задача завершена, менять её нельзя. Сначала верните её в работу: change_status со статусом in_progress и причиной в comment (это делает постановщик, собственник или сотрудник с правом менять чужие задачи).',
    )
  }
  // «Горит» has a right of its own (9): whoever holds it may change the priority without editing the task; the service
  // says which priority change it allows.
  const editing = FIELDS.some(
    (field) =>
      wanted[field] &&
      field !== 'due_date' &&
      field !== 'due_time' &&
      field !== 'coexecutors' &&
      !(field === 'priority' && (allowed.setHot || allowed.setPriority)),
  )
  if (editing && !allowed.edit) {
    return forbidden(
      'Название, описание, ответственного, приоритет и требование документа меняет только постановщик задачи, собственник или сотрудник с правом менять чужие задачи.',
    )
  }
  if (route === 'refused') {
    const mine = responsibleIdsOf(task).includes(actor.id)
    return forbidden(
      mine && task.priority === 'hot'
        ? 'Срок горящей задачи переносят только постановщик, собственник и сотрудник с правом менять чужие задачи: запросить перенос нельзя.'
        : mine && task.declinedAt !== null
          ? 'Вы отказались от этой задачи: срок теперь меняет постановщик.'
          : 'Срок задачи меняют постановщик, собственник и сотрудник с правом менять чужие задачи; ответственный может попросить о переносе.',
    )
  }
  if (route === 'request' && !reason) {
    return fail(
      'Менять срок напрямую вам нельзя, но можно попросить о переносе. Спросите у пользователя причину переноса и вызовите инструмент ещё раз с reason.',
      { code: 'reason_required', category: 'rule', field: 'reason' },
    )
  }
  // Refused up front: otherwise coexecutors would be changed first and the request refused after them.
  if (route === 'request' && details.pendingDueRequest) {
    return fail('Запрос на перенос срока уже ждёт решения постановщика.', { code: 'due_request_pending', category: 'conflict' })
  }
  if (wanted.coexecutors && !allowed.manageCoexecutors) {
    return forbidden('Соисполнителей меняют постановщик, собственник, сотрудник с правом менять чужие задачи и ответственный (пока он не отказался от задачи).')
  }
  return null
}

/** Changes a task: only what was asked, the rest stays; the rights are those of the person (the services check them). */
export function registerUpdateTool(server: McpServer, kit: Kit): void {
  const { ctx, load, describe, toDto, nameOf, dueText } = kit
  const { actor, services } = ctx

  defineTool(
    server,
    kit,
    'update_task',
    {
      title: 'Изменить задачу',
      strictInput: true,
      description:
        'Меняет задачу. Передавай только то, что просили изменить: остальные поля не указывай, они останутся как были. ' +
        'Название, описание, срок, время, ответственного, приоритет и «нужен документ» меняет постановщик, собственник или сотрудник с правом менять чужие задачи; соисполнителей — ещё и ответственный. ' +
        'Если срок сдвигает ответственный, а не постановщик, уйдёт запрос на перенос: нужна причина reason — спроси её, если её нет в просьбе; у горящей задачи запрос невозможен. ' +
        'Срок на выходной или праздник разрешён: в ответе будет due_warning — скажи об этом пользователю. ' +
        'Если «Горит» упирается в другую горящую задачу, ошибка подскажет, что делать (replace_hot или request_hot).',
      input: {
        ...DivisionWriteFields, ...teamFields,
        task_id: taskIdField,
        title: z.string().trim().min(1).max(200).optional().describe('Новое название (до 200 символов)'),
        description: z.string().max(10000).optional().describe('Новое описание (до 10 000 символов); пустая строка очищает описание'),
        due_date: DateString.optional().describe('Новый срок YYYY-MM-DD, только если его назвал пользователь'),
        due_time: TimeString.nullable()
          .optional()
          .describe('Новое время срока HH:MM. null — убрать время, дата остаётся. Нет поля — время не меняется'),
        reason: z.string().trim().min(1).max(1000).optional().describe('Причина переноса срока: нужна, только если срок сдвигает ответственный, а не постановщик'),
        responsible: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Новый ответственный: имя или «я». Нет поля — не меняется. Принятие сбрасывается: новый ответственный принимает задачу заново'),
        priority: z
          .enum(PRIORITIES)
          .optional()
          .describe('low — низкий, medium — средний, high — высокий, hot — «Горит» (ставит постановщик, собственник или сотрудник с правом на «Горит»; у сотрудника одна горящая задача)'),
        replace_hot: z
          .boolean()
          .optional()
          .describe('true — если у ответственного уже горит другая задача, снять с неё «Горит» (она станет «Высокий»). Только после согласия пользователя'),
        requires_document: z.boolean().optional().describe('true — без приложенного файла задачу не завершить; false — снять требование'),
        require_result_comment: z.boolean().optional().describe('true — свежий результат минимум 10 символов после trim для каждой сдачи; false — снять требование'),
        request_id: requestIdField,
        coexecutors_add: z.array(z.string().trim().min(1)).max(20).optional().describe('Имена тех, кого добавить в соисполнители; остальные остаются'),
        coexecutors_remove: z.array(z.string().trim().min(1)).max(20).optional().describe('Имена тех, кого убрать из соисполнителей; остальные остаются'),
        expected_updated_at: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !Number.isNaN(Date.parse(value)), 'Ожидается дата и время ISO, как updated_at из get_task')
          .optional()
          .describe(
            'Техническое: updated_at задачи из get_task или list_tasks. Если задачу с тех пор изменили, придёт конфликт и ничего не изменится. ' +
              'Соисполнители updated_at тоже двигают. У пользователя не спрашивать',
          ),
      },
      output: {
        task: TaskOut,
        changed: z.array(z.enum(FIELDS as [Field, ...Field[]])).describe('Какие поля поменялись'),
        due_change_requested: z.boolean().describe('true — срок не изменён, постановщику отправлен запрос на перенос'),
        due_warning: DueWarningOut.nullable().describe('Новый срок выпадает на выходной или праздник; иначе null'),
      },
      annotations: IDEMPOTENT,
    },
    async ({
      task_id,
      visibility, responsibles, audience_units, audience_offices, audience_office_groups,
      division_scope,
      division,
      title,
      description,
      due_date,
      due_time,
      reason,
      responsible,
      priority,
      replace_hot,
      requires_document,
      require_result_comment,
      request_id,
      coexecutors_add,
      coexecutors_remove,
      expected_updated_at,
    }) => once(kit, 'update_task', request_id, async () => {
      const details = await services.tasks.details(actor, task_id)
      const before = details.task
      if (expected_updated_at !== undefined && !sameInstant(expected_updated_at, before.updatedAt)) return staleTask()

      const dir = await load()
      const context = divisionInput({ division_scope, division }, dir, before.divisionId)
      const picked = pickPeople(kit, dir, before, { responsible, add: coexecutors_add, remove: coexecutors_remove })
      if ('error' in picked) return picked.error
      const { responsibleId, addIds, removeIds, nextCoexecutors, notes } = picked.people

      // ---------- what actually changes, and whether the person may ----------
      const team = teamInput(dir, { visibility, responsibles, audience_units, audience_offices, audience_office_groups })
      const wanted: Wanted = {
        team: Object.values(team).some(value => value !== undefined),
        division: Object.keys(context).length > 0 && (context.divisionScope !== before.divisionScope || context.divisionId !== before.divisionId),
        title: title !== undefined && title !== before.title,
        description: description !== undefined && description !== before.description,
        due_date: due_date !== undefined && due_date !== before.dueDate,
        due_time: due_time !== undefined && due_time !== before.dueTime,
        responsible: responsibleId !== before.responsibleId,
        priority: priority !== undefined && priority !== before.priority,
        requires_document: requires_document !== undefined && requires_document !== before.requiresDocument,
        require_result_comment: require_result_comment !== undefined && require_result_comment !== before.requireResultComment,
        coexecutors: addIds.length > 0 || removeIds.length > 0,
      }
      const asked = FIELDS.filter((field) => wanted[field])
      if (asked.length === 0) {
        const nothing = { task: toDto(dir, before), changed: [], due_change_requested: false, due_warning: null }
        return ok(`Изменять нечего: значения совпадают с текущими.${notes.length ? ` ${notes.join(' ')}` : ''}\n${taskReceiptText(nothing.task)}`, nothing)
      }
      const route = dueRoute(wanted, details.allowedActions)
      const refused = refuseUnallowed(actor, details, wanted, route, reason)
      if (refused) return refused

      // ---------- write: the task itself, then coexecutors, then the request (each step is one transaction) ----------
      // With a request the due fields stay as they are until the author decides.
      const asRequest = route === 'request'
      const changed = asked.filter((field) => !(asRequest && (field === 'due_date' || field === 'due_time')))
      const rowFields = changed.filter((field) => field !== 'coexecutors')
      const written: string[] = []
      let task = before
      if (rowFields.length > 0) {
        const direct = route === 'direct'
        const patch = UpdateTaskInput.parse({
          ...team,
          ...(wanted.division ? context : {}),
          title: wanted.title ? title : undefined,
          description: wanted.description ? description : undefined,
          requiresDocument: wanted.requires_document ? requires_document : undefined,
          requireResultComment: wanted.require_result_comment ? require_result_comment : undefined,
          responsibleId: wanted.responsible ? responsibleId : undefined,
          priority: wanted.priority ? priority : undefined,
          dueDate: direct && wanted.due_date ? due_date : undefined,
          dueTime: direct && wanted.due_time ? due_time : undefined,
          replaceHot: replace_hot ? true : undefined,
        })
        try {
          task = await services.tasks.update(actor, task_id, patch, expected_updated_at ? { expectedUpdatedAt: expected_updated_at } : undefined)
        } catch (error) {
          if (error instanceof ApiHttpError) {
            if (error.body.error === 'hot_limit') {
              const field = wanted.priority ? 'priority' : wanted.responsible ? 'responsible' : 'due_date'
              return hotLimitFail(kit, dir, error, { responsible: nameOf(dir, responsibleId), field, exists: true })
            }
            // update() raises a plain conflict only for a task changed since expected_updated_at.
            if (error.body.error === 'conflict' && expected_updated_at) return staleTask()
          }
          throw error
        }
        written.push(...rowFields.map((field) => LABELS[field]))
      }
      if (wanted.coexecutors) {
        // Only coexecutors change: the version the caller read is still the current one and is checked here. After a change
        // of the task itself it is not (update() has just moved it), and that step has already checked it.
        const options = rowFields.length === 0 && expected_updated_at ? { expectedUpdatedAt: expected_updated_at } : undefined
        try {
          task = await services.tasks.setCoexecutors(actor, task_id, { userIds: nextCoexecutors }, options)
        } catch (error) {
          if (options && error instanceof ApiHttpError && error.body.error === 'conflict') return staleTask()
          return refusal(kit, error, written.length ? `Уже изменено: ${written.join(', ')}; остальное не выполнено.` : undefined)
        }
        written.push(LABELS.coexecutors)
      }
      const requestedDate = due_date ?? before.dueDate
      const requestedTime = due_time === undefined ? before.dueTime : due_time
      if (asRequest) {
        try {
          await services.tasks.requestDueChange(actor, task_id, { dueDate: requestedDate, dueTime: requestedTime ?? undefined, reason: reason! })
        } catch (error) {
          return refusal(kit, error, written.length ? `Уже изменено: ${written.join(', ')}; запрос на перенос не отправлен.` : undefined)
        }
      }

      // ---------- the answer ----------
      // A new date, written or only asked for; a new time on the same date is no news.
      const warning = wanted.due_date ? dueWarning(due_date!) : null
      const said: string[] = []
      if (changed.length > 0) {
        said.push(`Изменено: ${changed.map((field) => (field === 'due_time' && due_time === null ? 'время срока убрано' : LABELS[field])).join(', ')}.`)
      }
      if (wanted.responsible) {
        said.push('Принятие сброшено: новый ответственный должен принять задачу заново.')
        if (before.coexecutorIds.includes(responsibleId)) said.push('Он больше не соисполнитель.')
      } else if (route === 'direct' && before.declinedAt !== null) {
        said.push('Отказ ответственного снят: задача снова ждёт принятия.')
      }
      if (replace_hot) {
        const claimed = (wanted.priority && priority === 'hot') || (wanted.responsible && before.priority === 'hot')
        const holder = claimed ? hotHolder(dir, responsibleId, before.id) : undefined
        if (holder) said.push(`Горящая задача «${holder.title}» теперь «Высокий».`)
      }
      if (asRequest) {
        said.push(`Срок сам не меняется: отправлен запрос на перенос на ${dueText({ dueDate: requestedDate, dueTime: requestedTime })}, его решит постановщик.`)
      }
      if (warning) said.push(dueWarningText(warning))
      said.push(...notes)
      return ok(`${said.join(' ')}\n${describe(dir, task)}\n${taskReceiptText(toDto(dir, task))}`, {
        task: toDto(dir, task),
        changed,
        due_change_requested: asRequest,
        due_warning: warning,
      })
    }, { checkReplay: taskReplayGuard(kit) }),
  )
}
