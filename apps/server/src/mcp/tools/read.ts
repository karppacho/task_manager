import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { allowedActions, busyCounts, canManageObservers, canCreateTaskReminder, DateString, hasRight, isOverdue, isScopeOnlyTaskReader, PRIORITIES, TASK_STATUS_LABELS, TASK_STATUSES } from '@task-manager/shared/model'
import { z } from 'zod'
import { CommentOut, defineTool, fail, ok, READ_ONLY, TaskOut, taskIdField, type Kit } from '../common'
import { fileOf, fileRefsText } from '../file-ref'
import { registerContextTool } from './read-context'
import { badCursor, decodeCursor } from './read-cursor'
import { loadUnits, orgOf, pickUnit } from './read-directory'
import { loadComments, registerHistoryTools } from './read-history'
import { registerInboxTools } from './read-inbox'
import { LIST_DEFAULT, LIST_MAX, matchingTasks, paginate, parseSortKey, type SortKey } from './read-list'
import { divisionIdOf } from './divisions'
import {
  ACTION_LABELS,
  ACTION_TOOLS,
  ACTIONS,
  allowedActionNames,
  BlockedOut,
  blockedReasons,
  ChecklistItemOut,
  DueRequestOut,
  FileOut,
  HotRequestOut,
  lastPingOf,
  SubtaskOut,
  TaskRefOut,
} from './read-task'

/** Tasks (list, card), who is busy; the rest of the reading side lives in read-*.ts next to this file. */

/** The card shows this many last comments; the rest is list_comments. */
const COMMENTS_IN_CARD = 10
/** The text of the card lists at most this many checklist items and subtasks (the rest is only counted). */
const CHECKLIST_IN_TEXT = 50
const SUBTASKS_IN_TEXT = 30

const NOT_FOUND_AMONG_STAFF = 'не найден среди сотрудников'

/** The checklist for the text of the card: the id of every item and whether it is ticked (what checklist_update needs). */
function checklistText(items: readonly { id: string; text: string; done: boolean }[]): string {
  if (items.length === 0) return ''
  const done = items.filter((item) => item.done).length
  const shown = items.slice(0, CHECKLIST_IN_TEXT)
  const lines = shown.map((item) => `• ${item.id} — ${item.done ? 'отмечен' : 'не отмечен'}: «${item.text}»`)
  const rest = items.length > shown.length ? `\nПоказаны первые ${shown.length} из ${items.length} пунктов.` : ''
  return `Чек-лист (${done}/${items.length}), для checklist_update и checklist_remove берите id пункта:\n${lines.join('\n')}${rest}`
}

/** The subtasks for the text of the card, with ids (get_task of a subtask needs one). */
function subtasksText(
  subtasks: readonly { id: string; title: string; status: keyof typeof TASK_STATUS_LABELS; responsible: string; due_date: string; overdue: boolean }[],
  progress: { done: number; total: number },
): string {
  if (subtasks.length === 0) return progress.total ? `Подзадачи: ${progress.done}/${progress.total} (вам видны не все).` : ''
  const shown = subtasks.slice(0, SUBTASKS_IN_TEXT)
  const lines = shown.map(
    (sub) => `• ${sub.id} «${sub.title}» — ${sub.responsible}, срок ${sub.due_date}, статус: ${TASK_STATUS_LABELS[sub.status]}${sub.overdue ? ', ПРОСРОЧЕНА' : ''}`,
  )
  const rest = subtasks.length > shown.length ? `\nПоказаны первые ${shown.length} из ${subtasks.length} подзадач.` : ''
  return `Подзадачи (${progress.done}/${progress.total}):\n${lines.join('\n')}${rest}`
}

export function registerReadTools(server: McpServer, kit: Kit): void {
  const { ctx, load, resolve, describe, toDto, nameOf, dueText, taskUrl, attachUrl, canAttachFiles } = kit
  const { actor, services, now, db } = ctx

  defineTool(
    server,
    kit,
    'list_tasks',
    {
      title: 'Список задач',
      strictInput: true,
      description:
        'Список задач, которые видит пользователь, ближайшие сроки первыми; в нём и подзадачи (level=sub — только они, level=top — без них). ' +
        'Все фильтры необязательные и работают вместе: слова из названия, описания, имени ответственного или переписки (query), люди, приоритет, отдел, статус, срок, период завершения, отказ, отмена. ' +
        'Ответ постраничный (по 40 задач, limit до 100): в нём total, has_more и next_cursor. Чтобы ответить «все задачи» или «сколько всего», дочитывай страницы: пока has_more=true, ' +
        'вызывай снова с теми же фильтрами и cursor=next_cursor. Если задачи менялись между страницами, изменившаяся может повториться или пропасть, остальные не дублируются и не теряются. ' +
        'Идентификаторы и технические параметры у пользователя не спрашивай.',
      input: {
        employee_division: z.string().trim().min(1).optional().describe('Подразделение сотрудников: отбор по принадлежности ответственного, не по контексту задачи.'),
        task_division: z.string().trim().min(1).optional().describe('Подразделение самой задачи, независимо от исполнителя.'),
        include_company: z.boolean().optional().describe('С task_division включить общие задачи компании. По умолчанию false.'),
        query: z.string().trim().min(1).max(200).optional().describe('Слова, которые должны встретиться в названии, описании, имени ответственного или переписке задачи'),
        responsible: z.string().trim().min(1).optional().describe('Имя ответственного сотрудника (полное или только имя / фамилия); «я» — сам пользователь'),
        author: z.string().trim().min(1).optional().describe('Имя постановщика (полное или только имя / фамилия); «я» — сам пользователь'),
        priority: z.enum(PRIORITIES).optional().describe('low — низкий, medium — средний, high — высокий, hot — горит'),
        unit: z.string().trim().min(1).optional().describe('Отдел ответственного, как его назвал пользователь (Дизайн, Служба поддержки, …); если такого нет, инструмент вернёт список отделов'),
        status: z.enum(TASK_STATUSES).optional().describe('new — ожидает принятия в работу, in_progress — в работе, review — результат на проверке, done — завершена (в том числе отменённые)'),
        only_overdue: z.boolean().optional().describe('true — только просроченные незавершённые задачи'),
        mine: z.boolean().optional().describe('true — только задачи, где пользователь ответственный'),
        due_from: DateString.optional().describe('Срок не раньше этой даты, YYYY-MM-DD включительно'),
        due_to: DateString.optional().describe('Срок не позже этой даты, YYYY-MM-DD включительно'),
        closed_from: DateString.optional().describe('Завершена не раньше этой даты (по Москве), YYYY-MM-DD включительно'),
        closed_to: DateString.optional().describe('Завершена не позже этой даты (по Москве), YYYY-MM-DD включительно'),
        level: z.enum(['top', 'sub']).optional().describe('top — только верхние задачи, sub — только подзадачи'),
        declined: z.boolean().optional().describe('true — только те, от которых ответственный отказался; false — без таких'),
        cancelled: z.boolean().optional().describe('true — только отменённые; false — без отменённых'),
        limit: z.number().int().min(1).max(LIST_MAX).default(LIST_DEFAULT).describe(`Сколько задач вернуть на странице (1–${LIST_MAX}, по умолчанию ${LIST_DEFAULT})`),
        cursor: z.string().trim().max(600).optional().describe('next_cursor из прошлого ответа с теми же фильтрами; в первый раз не передавать'),
      },
      output: {
        tasks: z.array(TaskOut),
        total: z.number().describe('Сколько всего задач подходит под фильтры'),
        returned_count: z.number().describe('Сколько задач на этой странице'),
        has_more: z.boolean(),
        next_cursor: z.string().nullable().describe('Передай в cursor, чтобы получить следующую страницу; null — это конец'),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      const { query, responsible, author, priority, unit, status, only_overdue, mine, due_from, due_to, closed_from, closed_to, level, declined, cancelled, limit, cursor } = args
      if (due_from && due_to && due_from > due_to) {
        return fail('Параметр due_from позже due_to: начало периода срока не может быть позже конца.', { code: 'validation', category: 'validation', field: 'due_from' })
      }
      if (closed_from && closed_to && closed_from > closed_to) {
        return fail('Параметр closed_from позже closed_to: начало периода завершения не может быть позже конца.', { code: 'validation', category: 'validation', field: 'closed_from' })
      }
      let after: SortKey | null = null
      if (cursor) {
        after = parseSortKey(decodeCursor(cursor))
        if (!after) return badCursor('list_tasks')
      }

      const dir = await load()
      const employeeDivisionId = args.employee_division ? divisionIdOf(args.employee_division, dir) : null
      const taskDivisionId = args.task_division ? divisionIdOf(args.task_division, dir) : null
      const person = responsible ? resolve(dir, responsible, dir.active, NOT_FOUND_AMONG_STAFF, 'responsible') : null
      if (person && 'error' in person) return person.error
      const writer = author ? resolve(dir, author, dir.active, NOT_FOUND_AMONG_STAFF, 'author') : null
      if (writer && 'error' in writer) return writer.error
      let unitId: string | null = null
      if (unit) {
        const picked = pickUnit(unit, await loadUnits(db))
        if ('error' in picked) return picked.error
        unitId = picked.unit.id
      }

      // Words are looked for in the chats too, as in the web list (from two characters on). A failed search only loses that bonus.
      let chatMatches: ReadonlySet<string> | undefined
      if (query && query.length >= 2) {
        try {
          chatMatches = new Set((await services.tasks.search(actor, { q: query, employeeDivisionId: employeeDivisionId ?? undefined, taskDivisionId: taskDivisionId ?? undefined, includeCompany: args.include_company })).taskIds)
        } catch (error) {
          ctx.logError(error)
        }
      }

      const found = matchingTasks(
        dir,
        {
          query: query ?? '',
          responsibleId: person?.user.id ?? null,
          authorId: writer?.user.id ?? null,
          unitId,
          employeeDivisionId,
          taskDivisionId,
          includeCompany: args.include_company === true,
          status: status ?? null,
          priority: priority ?? null,
          dueFrom: due_from ?? null,
          dueTo: due_to ?? null,
          closedFrom: closed_from ?? null,
          closedTo: closed_to ?? null,
          mine: mine === true,
          onlyOverdue: only_overdue === true,
          level: level ?? null,
          declined: declined ?? null,
          cancelled: cancelled ?? null,
        },
        now(),
        chatMatches,
      )
      const page = paginate(found, limit, after)
      if (page.total === 0) return ok('Задач по этим условиям нет.', { tasks: [], total: 0, returned_count: 0, has_more: false, next_cursor: null })
      const more = page.nextCursor ? `; есть ещё — вызови list_tasks с cursor=${page.nextCursor} и теми же фильтрами` : ''
      const lines = page.tasks.map((task) => `${describe(dir, task)}${task.parentId ? ', подзадача' : ''}\nДанные задачи: ${JSON.stringify(toDto(dir, task))}`)
      return ok(
        page.tasks.length === 0
          ? `Больше задач по этим условиям нет (всего ${page.total}).`
          : `Показано ${page.tasks.length} из ${page.total}${more}.\n${lines.join('\n')}`,
        {
          tasks: page.tasks.map((task) => toDto(dir, task)),
          total: page.total,
          returned_count: page.tasks.length,
          has_more: page.hasMore,
          next_cursor: page.nextCursor,
        },
      )
    },
  )

  defineTool(
    server,
    kit,
    'get_task',
    {
      title: 'Карточка задачи',
      description:
        'Полная карточка одной задачи: описание, участники, срок и статус, подзадачи и родитель, чек-лист, список файлов, ожидающий перенос срока, запросы «Горит», последние 10 комментариев ' +
        '(старые — list_comments, историю — get_history). Вызывай перед любым действием над задачей и на «что с задачей». ' +
        'allowed_actions — что пользователю можно сделать с ней сейчас, blocked_reasons — что мешает или какой ввод нужен (документ для завершения, причина возврата, свою задачу не отклонить, чат завершённой задачи только для чтения): ' +
        'читай их до попытки действия и объясняй ограничение, не переспрашивая поля. Действие → инструмент: ' +
        `${ACTION_TOOLS}. ` +
        'decide_due_request имеет смысл, только если есть pending_due_request. ' +
        'current_submission содержит ID именно показанной сдачи для accept_task_result/return_task_result; при конфликте нужно новое решение по заново показанному результату. Наблюдатели не исполнители; их меняет set_task_observers. ' +
        'Файлы: список — files; приложить файл, который пользователь прислал в чат ChatGPT, можно инструментом attach_file (он есть только у ChatGPT), ' +
        'в остальных случаях дай пользователю attach_url: задача откроется на блоке файлов, там нужно нажать «Прикрепить». ' +
        'Всё, что нужно для следующего вызова (id пунктов чек-листа, подзадач, комментариев и запросов «Горит»), есть и в тексте ответа. ' +
        'Идентификатор задачи берётся из list_tasks, у пользователя его не спрашивай.',
      input: { task_id: taskIdField },
      strictInput: true,
      output: {
        task: TaskOut,
        current_submission: z.strictObject({ submission_event_id: z.uuid(), submitted_at: z.string() }).nullable()
          .describe('Точная показанная сдача для accept_task_result/return_task_result. Только при review; не спрашивать ID у пользователя и не заменять ID после конфликта без нового решения'),
        parent: TaskRefOut.nullable().describe('Родительская задача, если это подзадача'),
        subtasks: z.array(SubtaskOut).describe('Подзадачи, которые видит пользователь'),
        checklist: z.array(ChecklistItemOut),
        files: z.array(FileOut).describe('Файлы задачи и отправленных комментариев с источником и comment_id, без ссылок на скачивание'),
        attach_url: z.string().nullable().describe('Ссылка для документа задачи, когда доступно прикрепление'),
        allowed_actions: z.array(z.enum(ACTIONS)).describe('Что можно сделать с задачей сейчас'),
        blocked_reasons: z.array(BlockedOut).describe('Что мешает действию или какой ввод нужен'),
        pending_due_request: DueRequestOut.nullable().describe('Запрос ответственного на перенос срока, ждущий решения'),
        hot_requests: z.array(HotRequestOut).describe('Ожидающие запросы «Горит» по этой задаче'),
        comments: z.array(CommentOut).describe('Последние 10 комментариев в порядке написания (старые выше)'),
      },
      annotations: READ_ONLY,
    },
    async ({ task_id }) => {
      const details = await services.tasks.details(actor, task_id)
      const dir = await load()
      const { task, allowedActions: allowed, pendingDueRequest } = details
      const org = orgOf(dir)
      const readOnly = isScopeOnlyTaskReader(actor, task, { org, parent: details.parent ?? undefined })
      const attachmentLink = readOnly || task.status === 'done' || task.status === 'review' ? null : attachUrl(task.id)
      const files = await services.attachments.list(actor, task.id)
      const fileRefs = files.map((file) => fileOf(file, (userId) => nameOf(dir, userId)))
      const { entries } = await loadComments(kit, dir, task.id, COMMENTS_IN_CARD)
      const comments = entries.map((entry) => entry.comment).reverse()

      const allowedNames = allowedActionNames(allowed, canManageObservers(actor, task), canCreateTaskReminder(actor, task)).filter((action) => action !== 'decide_due_request' || pendingDueRequest !== null)
      const currentSubmission = details.currentSubmission ? {
        submission_event_id: details.currentSubmission.eventId, submitted_at: details.currentSubmission.submittedAt,
      } : null
      const blocked = blockedReasons({
        actor,
        task,
        allowed,
        allowedIfNotHot: allowedActions(actor, { ...task, priority: 'medium' }, { org, parent: details.parent ?? undefined }),
        hasPendingDueRequest: pendingDueRequest !== null,
        lastPingAt: lastPingOf(details.events),
        now: now(),
        attachUrl: attachUrl(task.id),
        canAttachFiles,
        subtasks: details.subtasks,
        nameOf: (userId) => nameOf(dir, userId),
      })
      const due = pendingDueRequest && {
        id: pendingDueRequest.id,
        new_due_date: pendingDueRequest.newDueDate,
        new_due_time: pendingDueRequest.newDueTime,
        reason: pendingDueRequest.reason,
        requested_by: nameOf(dir, pendingDueRequest.requestedBy),
      }
      // I answer a «Горит» request when I author the hot task it is about; the owner and right 11 answer for every one
      // they see (the service wants the hot task visible to whoever answers, and `byId` holds only the visible ones).
      const byId = new Map(dir.tasks.map((visible) => [visible.id, visible]))
      const hotRequests = details.hotRequests.map((request) => {
        const holder = byId.get(request.holderTaskId)
        return {
          id: request.id,
          asking_task: { id: request.taskId, title: request.taskTitle },
          holder_task: { id: request.holderTaskId, title: request.holderTaskTitle },
          requested_by: nameOf(dir, request.requestedBy),
          comment: request.comment,
          waiting_for_me: holder !== undefined && (hasRight(actor, 'edit_tasks') || holder.authorId === actor.id) &&
            !isScopeOnlyTaskReader(actor, holder, { org, parent: holder.parentId ? byId.get(holder.parentId) : undefined }),
        }
      })
      const subtasks = details.subtasks.map((sub) => ({
        id: sub.id,
        title: sub.title,
        status: sub.status,
        responsible: nameOf(dir, sub.responsibleId),
        due_date: sub.dueDate,
        overdue: isOverdue(sub, now()),
      }))

      const lines = [
        describe(dir, task),
        details.parent ? `Подзадача задачи «${details.parent.title}» (${details.parent.id}).` : '',
        `Постановщик: ${nameOf(dir, task.authorId)}.`,
        task.coexecutorIds.length ? `Соисполнители: ${task.coexecutorIds.map((id) => nameOf(dir, id)).join(', ')}.` : '',
        `Наблюдатели (не исполнители): ${(task.observerIds ?? []).map((id) => `${nameOf(dir, id)} (id ${id})`).join(', ') || 'нет'}.`,
        `Обязательный результат: ${task.requireResultComment ? 'да, минимум 10 символов после trim' : 'нет'} (require_result_comment=${task.requireResultComment ?? false}).`,
        `Результат (result_comment): ${task.resultComment ?? 'нет'}. Последняя сдача (last_submitted_at): ${task.lastSubmittedAt ?? 'нет'}.`,
        currentSubmission ? `Показанная сдача: submission_event_id=${currentSubmission.submission_event_id}; submitted_at=${currentSubmission.submitted_at}. Принимать/возвращать только этот ID. При конфликте заново получите get_task и новое решение пользователя; не принимайте другую сдачу автоматически.` : 'Текущей сдачи для проверки нет (current_submission=null).',
        task.description ? `Описание: ${task.description}` : '',
        task.declineComment ? `Причина отказа: ${task.declineComment}` : '',
        blocked.length ? `Что мешает или требует ввода: ${blocked.map((reason) => `${ACTION_LABELS[reason.action]} — ${reason.message}`).join(' ')}` : '',
        allowedNames.length ? `Можно сделать: ${allowedNames.join(', ')}.` : 'Сделать с задачей сейчас ничего нельзя, только читать.',
        due
          ? `Ждёт решения перенос срока на ${dueText({ dueDate: due.new_due_date, dueTime: due.new_due_time })} (просит ${due.requested_by}): ${due.reason}`
          : '',
        ...hotRequests.map(
          (request) =>
            `Запрос «Горит» (id ${request.id}): «${request.asking_task.title}» (${request.asking_task.id}) просит флаг вместо «${request.holder_task.title}» (${request.holder_task.id}) — ${request.requested_by}${request.comment ? `: ${request.comment}` : ''}; ${request.waiting_for_me ? `ждёт вашего ответа (decide_hot_request по задаче ${request.holder_task.id})` : 'ждёт ответа постановщика горящей задачи'}.`,
        ),
        // Claude reads only this text: everything the next call needs (ids of items, subtasks, comments) stands here.
        checklistText(details.checklist),
        subtasksText(subtasks, task.subtasks),
        files.length ? `Файлов: ${files.length} (${fileRefsText(fileRefs)}).` : '',
        `Ссылка: ${taskUrl(task.id)}`,
        attachmentLink === null
          ? (task.status === 'review' ? 'На проверке основные поля, результат, документы и чек-лист заморожены. Обсуждение с файлами и управление наблюдателями доступны по общим правам.' : '')
          : `Приложить файл: ${attachmentLink} (задача откроется на блоке файлов, пользователь нажимает «Прикрепить»)${canAttachFiles ? '; файл из чата ChatGPT — attach_file' : ''}.`,
        comments.length
          ? `Последние комментарии${task.commentCount > comments.length ? ` (${comments.length} из ${task.commentCount}, остальные — list_comments)` : ''}:\n${comments.map((comment) => `— ${comment.author} (id ${comment.id}${comment.via ? `, через ${comment.via}` : ''}): ${comment.text}${comment.files.length ? ` [файлов: ${comment.files.length}] ${fileRefsText(comment.files)}` : ''}`).join('\n')}`
          : 'Комментариев нет.',
      ].filter(Boolean)

      return ok(lines.join('\n'), {
        task: toDto(dir, task),
        current_submission: currentSubmission,
        parent: details.parent ? { id: details.parent.id, title: details.parent.title } : null,
        subtasks,
        checklist: details.checklist.map((item) => ({ id: item.id, text: item.text, done: item.done })),
        files: fileRefs,
        attach_url: attachmentLink,
        allowed_actions: allowedNames,
        blocked_reasons: blocked,
        pending_due_request: due,
        hot_requests: hotRequests,
        comments,
      })
    },
  )

  defineTool(
    server,
    kit,
    'who_is_busy',
    {
      title: 'Кто чем занят',
      description:
        'Считает видимые пользователю новые задачи и задачи в работе для каждого назначенного ответственного, включая просроченные. ' +
        'Исключает задачи с отказом. Краткий статус загрузки показывает get_brief_workloads.',
      input: {},
      output: { people: z.array(z.strictObject({ name: z.string(), open: z.number(), overdue: z.number() })) },
      annotations: READ_ONLY,
    },
    async () => {
      const dir = await load()
      const counts = busyCounts(dir.tasks, now())
      const people = [...counts.entries()]
        .map(([id, entry]) => ({ name: nameOf(dir, id), ...entry }))
        .sort((a, b) => b.open - a.open || a.name.localeCompare(b.name, 'ru'))
      if (people.length === 0) return ok('Открытых задач нет.', { people: [] })
      const lines = people.map((p) => `${p.name}: открытых ${p.open}${p.overdue ? `, из них просрочено ${p.overdue}` : ''}`)
      return ok(
        `Загрузка по видимым вам задачам (новые и в работе, без завершённых и без задач, от которых отказались). Общая задача учтена у каждого ответственного.\n${lines.join('\n')}`,
        { people },
      )
    },
  )

  registerContextTool(server, kit)
  registerHistoryTools(server, kit)
  registerInboxTools(server, kit)
}
