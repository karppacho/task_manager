import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { PRIORITY_LABELS, type MessageDto, type Priority, type TaskEvent } from '@task-manager/shared/model'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { checklistItems, taskEvents } from '../../db/schema'
import { toEventDto } from '../../modules/tasks/mapping'
import { CommentOut, defineTool, ok, READ_ONLY, taskIdField, type Directory, type Kit } from '../common'
import { badCursor, collectPages, decodeCursor, encodeCursor, isTimestampCursor, UUID_PATTERN } from './read-cursor'
import { shortMoment } from './read-format'
import { fileOf, fileRefsText } from '../file-ref'

/** get_history and list_comments, and the comment helpers get_task shares. */

const PAGE_DEFAULT = 20
const PAGE_MAX = 100

type CommentDto = z.infer<typeof CommentOut>
type Payload = Record<string, unknown>

// ---------- comments ----------

export function commentOf(kit: Kit, dir: Directory, taskId: string, message: MessageDto): CommentDto {
  return {
    id: message.id,
    task_id: taskId,
    author: message.authorId ? kit.nameOf(dir, message.authorId) : 'система',
    text: message.body,
    created_at: message.createdAt,
    edited_at: message.editedAt,
    via: message.via,
    files: message.attachments.map((file) => fileOf(file, (userId) => kit.nameOf(dir, userId))),
  }
}

export interface CommentEntry {
  comment: CommentDto
  /** Number of metadata-only file refs, also named in the text response. */
  files: number
}

/** Ordinary, not deleted messages of the task chat, newest first; `next` is the cursor for older ones. */
export async function loadComments(kit: Kit, dir: Directory, taskId: string, limit: number, before?: string) {
  const { actor, services } = kit.ctx
  const found = await collectPages(
    limit,
    before,
    async (cursor, size) => {
      const page = await services.chats.page(actor, taskId, { before: cursor, limit: size })
      return { items: page.messages, next: page.nextBefore }
    },
    (message) => message.kind === null && !message.deleted,
  )
  const entries: CommentEntry[] = found.items.map((message) => ({ comment: commentOf(kit, dir, taskId, message), files: message.attachments.length }))
  return { entries, next: found.next }
}

// ---------- history ----------

const Change = z.strictObject({ from: z.string().nullable(), to: z.string().nullable() })

const EventDetailsOut = z.strictObject({
  division: Change.optional().describe('Подразделение задачи до и после, с названиями на дату события'),
  due: Change.optional().describe('Срок до и после'),
  priority: Change.optional().describe('Приоритет до и после'),
  responsible: Change.optional().describe('Ответственный до и после'),
  coexecutors: z.strictObject({ added: z.array(z.string()), removed: z.array(z.string()) }).optional().describe('Кого добавили и кого убрали'),
  fields: z.array(z.string()).optional().describe('Что ещё изменили в задаче (название, описание, …)'),
  item: z.string().optional().describe('Пункт чек-листа'),
  done: z.boolean().optional().describe('Пункт чек-листа отмечен или снят'),
  item_change: Change.optional().describe('Текст пункта до и после; null — прежнее или новое значение неизвестно'),
  done_change: z.strictObject({ from: z.boolean().nullable(), to: z.boolean().nullable() }).optional().describe('Отметка пункта до и после; null — значение неизвестно'),
  file: z.string().optional().describe('Имя приложенного или удалённого файла'),
  result: z.string().optional().describe('Решение по запросу или как закрыта подзадача'),
  message_id: z.string().optional().describe('Ссылка на сообщение обсуждения; текст и файлы читаются отдельно'),
})
type EventDetails = z.infer<typeof EventDetailsOut>

const HistoryEventOut = z.strictObject({
  id: z.string(),
  at: z.string().describe('Когда, ISO (UTC)'),
  actor: z.string().describe('Имя или «система»'),
  type: z.string().describe('Технический вид события'),
  action: z.string().describe('Что произошло, по-русски'),
  comment: z.string().nullable().describe('Комментарий к действию или причина отказа / переноса срока'),
  via: z.string().nullable().describe('«Claude», «ChatGPT», «нейросеть» — если действие сделала нейросеть'),
  details: EventDetailsOut,
})

// Record over TaskEvent: a new event type in the shared model fails typecheck until it gets a label here.
const EVENT_ACTIONS: Record<TaskEvent, string> = {
  task_commented: 'Комментарий в обсуждении',
  task_submitted: 'сдал(а) результат',
  task_returned: 'вернул(а) результат в работу',
  observers_changed: 'изменил(а) наблюдателей',
  task_created: 'поставил(а) задачу',
  task_started: 'взял(а) в работу',
  task_completed: 'завершил(а)',
  task_cancelled: 'отменил(а)',
  task_reopened: 'вернул(а) в работу',
  due_changed: 'изменил(а) срок',
  due_change_requested: 'попросил(а) перенос срока',
  due_change_decided: 'ответил(а) на запрос переноса',
  due_reminder: 'напоминание о сроке',
  hot_set: 'поставил(а) «Горит»',
  task_overdue: 'срок прошёл',
  task_declined: 'отказ от задачи',
  task_pinged: 'напомнил(а) исполнителю',
  task_updated: 'изменил(а) задачу',
  coexecutors_changed: 'изменил(а) соисполнителей',
  checklist_item_added: 'добавил(а) пункт чек-листа',
  checklist_item_updated: 'изменил(а) пункт чек-листа',
  checklist_item_removed: 'удалил(а) пункт чек-листа',
}

// Server-only history and «Горит» request events; the shared event list does not know them.
const HOT_REQUEST_ACTIONS: Record<string, string> = {
  hot_requested: 'попросил(а) «Горит»',
  hot_request_decided: 'ответил(а) на запрос «Горит»',
  hot_request_cancelled: 'запрос «Горит» закрыт',
  attachment_added: 'приложил(а) файл',
  attachment_removed: 'удалил(а) файл',
  checklist_items_done: 'отметил(а) открытые пункты чек-листа при завершении задачи',
}

/** The changed fields of task_updated that have no block of their own. */
const FIELD_LABELS: Record<string, string> = {
  title: 'название',
  description: 'описание',
  requiresDocument: 'обязательность документа',
  startDate: 'дата начала',
}

export function actionOf(type: string, details: EventDetails = {}): string {
  if (type === 'checklist_item_updated') {
    const renamed = typeof details.item_change?.to === 'string'
    const done = details.done_change?.to
    if (renamed && done === true) return 'переименовал(а) и отметил(а) пункт чек-листа'
    if (renamed && done === false) return 'переименовал(а) пункт чек-листа и снял(а) отметку'
    if (renamed) return 'переименовал(а) пункт чек-листа'
    if (done === true) return 'отметил(а) пункт чек-листа'
    if (done === false) return 'снял(а) отметку с пункта чек-листа'
  }
  return (EVENT_ACTIONS as Record<string, string>)[type] ?? HOT_REQUEST_ACTIONS[type] ?? type
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null)
const record = (value: unknown): Payload | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Payload) : null)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const priorityLabel = (value: unknown): string | null => (typeof value === 'string' && value in PRIORITY_LABELS ? PRIORITY_LABELS[value as Priority] : null)

/** «2026-11-05 10:00» or «2026-11-05» from { dueDate, dueTime }. */
function dueOf(value: unknown): string | null {
  const part = record(value)
  const date = part ? text(part.dueDate) : null
  if (!date) return null
  const time = text(part?.dueTime)
  return time ? `${date} ${time}` : date
}

/**
 * Before and after of what the event changed, with names instead of ids. `itemText` finds the text of a checklist item
 * by its id: ticking an item does not write the text into the event.
 */
export function eventDetails(type: string, payload: Payload, nameOf: (id: string) => string, itemText: (id: string) => string | null = () => null): EventDetails {
  const named = (id: unknown) => (typeof id === 'string' ? nameOf(id) : null)
  switch (type) {
    case 'task_commented':
      return typeof payload.messageId === 'string' ? { message_id: payload.messageId } : {}
    case 'task_created': {
      const details: EventDetails = {}
      const to = dueOf({ dueDate: payload.dueDate, dueTime: payload.dueTime })
      if (to) details.due = { from: null, to }
      const responsible = named(payload.responsibleId)
      if (responsible) details.responsible = { from: null, to: responsible }
      const priority = priorityLabel(payload.priority)
      if (priority) details.priority = { from: null, to: priority }
      const coexecutors = strings(payload.coexecutorIds)
      if (coexecutors.length > 0) details.coexecutors = { added: coexecutors.map(nameOf), removed: [] }
      return details
    }
    case 'due_changed':
    case 'due_change_requested': {
      const to = dueOf(payload.to)
      return to ? { due: { from: dueOf(payload.from), to } } : {}
    }
    case 'due_change_decided':
      return { result: payload.approved === true ? 'перенос согласован' : 'в переносе отказано' }
    case 'hot_set':
      return { priority: { from: priorityLabel(payload.from), to: PRIORITY_LABELS.hot } }
    case 'hot_request_decided':
      return { result: payload.approved === true ? 'уступили «Горит»' : 'оставили «Горит» у своей задачи' }
    case 'task_updated': {
      const changes = record(payload.changes) ?? {}
      const details: EventDetails = {}
      const responsible = record(changes.responsibleId)
      if (responsible) details.responsible = { from: named(responsible.from), to: named(responsible.to) }
      const priority = record(changes.priority)
      if (priority) details.priority = { from: priorityLabel(priority.from), to: priorityLabel(priority.to) }
      const division = record(changes.divisionContext)
      if (division) details.division = { from: text(record(division.from)?.label), to: text(record(division.to)?.label) }
      const fields = Object.keys(changes).map((key) => FIELD_LABELS[key]).filter((label): label is string => Boolean(label))
      if (fields.length > 0) details.fields = fields
      return details
    }
    case 'coexecutors_changed':
      return { coexecutors: { added: strings(payload.added).map(nameOf), removed: strings(payload.removed).map(nameOf) } }
    case 'checklist_item_added':
    case 'checklist_item_removed': {
      const item = text(payload.text)
      return item ? { item } : {}
    }
    case 'task_completed':
    case 'task_cancelled': {
      // A subtask closed together with its parent.
      const parent = text(record(payload.byParent)?.title)
      return parent ? { result: `${type === 'task_completed' ? 'завершена' : 'отменена'} вместе с основной задачей «${parent}»` } : {}
    }
    case 'checklist_items_done':
      return typeof payload.count === 'number' ? { result: `отмечено пунктов: ${payload.count}` } : {}
    case 'attachment_added':
    case 'attachment_removed': {
      const file = text(payload.fileName)
      return file ? { file } : {}
    }
    case 'checklist_item_updated': {
      const changes = record(payload.changes) ?? {}
      const details: EventDetails = {}
      const itemChange = record(changes.text)
      const doneChange = record(changes.done)
      if (itemChange && (text(itemChange.from) !== null || text(itemChange.to) !== null)) {
        details.item_change = { from: text(itemChange.from), to: text(itemChange.to) }
      }
      if (doneChange && (typeof doneChange.from === 'boolean' || typeof doneChange.to === 'boolean')) {
        details.done_change = { from: typeof doneChange.from === 'boolean' ? doneChange.from : null, to: typeof doneChange.to === 'boolean' ? doneChange.to : null }
      }
      const item = text(itemChange?.to) ?? (typeof payload.itemId === 'string' ? itemText(payload.itemId) : null)
      if (item) details.item = item
      const done = doneChange?.to
      if (typeof done === 'boolean') details.done = done
      return details
    }
    default:
      return {}
  }
}

/** Events whose action already names the one thing they change («изменил(а) срок»): no label in front of the values. */
const NAMED_BY_ACTION: Record<string, keyof EventDetails> = { due_changed: 'due', due_change_requested: 'due', coexecutors_changed: 'coexecutors' }

/** The details of an event as a short phrase for the text answer: «ответственный Иван → Пётр». */
export function detailsText(details: EventDetails, type = ''): string {
  const bare = NAMED_BY_ACTION[type]
  const label = (key: keyof EventDetails, words: string) => (bare === key ? '' : `${words} `)
  const change = (key: 'due' | 'priority' | 'responsible' | 'division', words: string) => {
    const value = details[key]!
    return `${label(key, words)}${value.from ? `${value.from} → ${value.to ?? '—'}` : (value.to ?? '—')}`
  }
  const parts: string[] = []
  if (details.responsible) parts.push(change('responsible', 'ответственный'))
  if (details.due) parts.push(change('due', 'срок'))
  if (details.priority) parts.push(change('priority', 'приоритет'))
  if (details.division) parts.push(change('division', 'подразделение задачи'))
  if (details.coexecutors) {
    const { added, removed } = details.coexecutors
    parts.push(`${label('coexecutors', 'соисполнители:')}${[...added.map((person) => `+${person}`), ...removed.map((person) => `−${person}`)].join(', ') || 'без изменений'}`)
  }
  if (details.fields) parts.push(`изменено: ${details.fields.join(', ')}`)
  if (details.item_change) {
    const { from, to } = details.item_change
    parts.push(`пункт ${from === null ? '(прежний текст неизвестен)' : `«${from}»`} → ${to === null ? '(новый текст неизвестен)' : `«${to}»`}${details.done === undefined ? '' : details.done ? '; пункт отмечен' : '; отметка снята'}`)
  } else if (details.item) parts.push(`пункт «${details.item}»${details.done === undefined ? '' : details.done ? ' отмечен' : ', отметка снята'}`)
  else if (details.done !== undefined) parts.push(details.done ? 'пункт отмечен' : 'отметка с пункта снята')
  if (details.file) parts.push(`файл «${details.file}»`)
  if (details.result) parts.push(details.result)
  return parts.join('; ')
}

/** A row's cursor value: the microsecond timestamp as Postgres has it (a JS Date would cut it to milliseconds). */
const AT_CURSOR = sql<string>`to_char(${taskEvents.at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export function registerHistoryTools(server: McpServer, kit: Kit): void {
  const { ctx, load, nameOf } = kit
  const { actor, services, db } = ctx

  defineTool(
    server,
    kit,
    'get_history',
    {
      title: 'История задачи',
      description:
        'История одной задачи, новые записи сверху: кто, когда и что сделал (взял в работу, завершил, вернул, отказался, сменил срок / приоритет / ответственного / соисполнителей, ' +
        'попросил перенос срока, поставил «Горит», правил чек-лист), с комментарием или причиной и пометкой «через нейросеть». ' +
        'Вызывай, когда спрашивают «что с задачей было», «кто и почему поменял срок», «почему вернули». По умолчанию 20 записей; если has_more — вызови снова с cursor=next_cursor. ' +
        'Идентификатор задачи берётся из list_tasks, у пользователя его не спрашивай.',
      input: {
        task_id: taskIdField,
        limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT).describe(`Сколько записей вернуть (1–${PAGE_MAX}, по умолчанию ${PAGE_DEFAULT})`),
        cursor: z.string().trim().max(600).optional().describe('next_cursor из прошлого ответа этого инструмента, чтобы получить более старые записи'),
      },
      output: { events: z.array(HistoryEventOut), has_more: z.boolean(), next_cursor: z.string().nullable() },
      annotations: READ_ONLY,
    },
    async ({ task_id, limit, cursor }) => {
      let after: { a: string; i: string } | null = null
      if (cursor) {
        const raw = decodeCursor(cursor)
        if (!raw || typeof raw.a !== 'string' || typeof raw.i !== 'string' || !isTimestampCursor(raw.a) || !UUID_PATTERN.test(raw.i)) return badCursor('get_history')
        after = { a: raw.a, i: raw.i }
      }
      // Whether the task is visible is the service's call (404 otherwise); the rows are read here with a cursor.
      const { task } = await services.tasks.details(actor, task_id)
      const dir = await load()
      const rows = await db
        .select({ event: taskEvents, cursor: AT_CURSOR })
        .from(taskEvents)
        .where(
          and(
            eq(taskEvents.taskId, task.id),
            after ? sql`(${taskEvents.at}, ${taskEvents.id}) < (${after.a}::timestamptz, ${after.i}::uuid)` : undefined,
          ),
        )
        .orderBy(desc(taskEvents.at), desc(taskEvents.id))
        .limit(limit + 1)
      const page = rows.slice(0, limit)
      const projected = await services.tasks.projectHistory(actor, task.id, page.map(({ event }) => toEventDto(event)))
      const visiblePayloads = new Map(projected.map((event) => [event.id, event.payload]))
      const hasMore = rows.length > limit
      const last = page.at(-1)
      const nextCursor = hasMore && last ? encodeCursor({ a: last.cursor, i: last.event.id }) : null
      const name = (id: string) => nameOf(dir, id)
      // The text of the ticked items: they are still on the task (a removed item has its text in its own event).
      const items = page.some(({ event }) => event.type === 'checklist_item_updated')
        ? new Map((await db.select({ id: checklistItems.id, text: checklistItems.text }).from(checklistItems).where(eq(checklistItems.taskId, task.id))).map((row) => [row.id, row.text]))
        : new Map<string, string>()
      const events = page.map(({ event }) => {
        const payload = visiblePayloads.get(event.id)!
        const details = eventDetails(event.type, payload, name, (itemId) => items.get(itemId) ?? null)
        return {
          id: event.id,
          at: event.at.toISOString(),
          actor: event.actorId ? name(event.actorId) : 'система',
          type: event.type,
          action: actionOf(event.type, details),
          comment: text(payload.comment) ?? text(payload.reason),
          via: text(payload.via),
          details,
        }
      })
      if (events.length === 0) return ok(`В истории «${task.title}» записей нет.`, { events: [], has_more: false, next_cursor: null })
      const lines = events.map((event) => {
        const details = detailsText(event.details, event.type)
        const comment = event.comment ? ` — «${event.comment}»` : ''
        const via = event.via ? ` (через ${event.via})` : ''
        return `${shortMoment(event.at)} ${event.actor} ${event.action}${details ? `: ${details}` : ''}${comment}${via}`
      })
      const more = nextCursor ? `\nЕсть ещё более старые записи — вызови get_history с cursor=${nextCursor} (тот же task_id).` : ''
      return ok(`История «${task.title}», новые сверху (время московское):\n${lines.join('\n')}${more}`, {
        events,
        has_more: hasMore,
        next_cursor: nextCursor,
      })
    },
  )

  defineTool(
    server,
    kit,
    'list_comments',
    {
      title: 'Комментарии к задаче',
      description:
        'Все сообщения из чата одной задачи, новые сверху, с id, автором, временем, пометкой «изменено» и «через нейросеть» — только чат задачи (общий чат, группы и личные чаты недоступны). ' +
        'Нужен, когда в карточке (get_task) показаны только последние 10 комментариев, а нужно больше, или чтобы найти id комментария. ' +
        'По умолчанию 20 сообщений; если has_more — вызови снова с cursor=next_cursor, пока не дочитаешь. Удалённые сообщения не показываются. ' +
        'Идентификатор задачи берётся из list_tasks, у пользователя его не спрашивай.',
      input: {
        task_id: taskIdField,
        limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT).describe(`Сколько сообщений вернуть (1–${PAGE_MAX}, по умолчанию ${PAGE_DEFAULT})`),
        cursor: z.string().trim().max(100).optional().describe('next_cursor из прошлого ответа этого инструмента, чтобы получить более старые сообщения'),
      },
      output: { comments: z.array(CommentOut), has_more: z.boolean(), next_cursor: z.string().nullable() },
      annotations: READ_ONLY,
    },
    async ({ task_id, limit, cursor }) => {
      if (cursor && !isTimestampCursor(cursor)) return badCursor('list_comments')
      // The task first: a chat key of the general chat or of a group is «не найдено» here, not a leak of that chat.
      const { task } = await services.tasks.details(actor, task_id)
      const dir = await load()
      const { entries, next } = await loadComments(kit, dir, task.id, limit, cursor)
      const comments = entries.map((entry) => entry.comment)
      if (comments.length === 0 && next === null) {
        return ok(cursor ? 'Более старых комментариев нет.' : `В чате «${task.title}» комментариев нет.`, { comments: [], has_more: false, next_cursor: null })
      }
      const lines = entries.map(({ comment, files }) => {
        const attached = files > 0 ? ` [файлов: ${files}] ${fileRefsText(comment.files)}` : ''
        const edited = comment.edited_at ? ', изменён' : ''
        const via = comment.via ? `, через ${comment.via}` : ''
        return `— ${comment.author} (${shortMoment(comment.created_at)}${edited}${via}, id ${comment.id}): ${comment.text}${attached}`
      })
      const more = next ? `\nЕсть ещё более старые — вызови list_comments с cursor=${next} (тот же task_id).` : ''
      return ok(`Комментарии к «${task.title}», новые сверху (время московское):\n${lines.join('\n')}${more}`, {
        comments,
        has_more: next !== null,
        next_cursor: next,
      })
    },
  )
}

