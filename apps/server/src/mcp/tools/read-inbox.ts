import { responsibleIdsOf } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { allowedActions, hasRight, isOverdue, isScopeOnlyTaskReader, NOTIFICATION_KIND_INFO, type NotificationDto, type Task } from '@task-manager/shared/model'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import type { Db } from '../../db/client'
import { dueChangeRequests, hotRequests, tasks, type DueChangeRequest } from '../../db/schema'
import { defineTool, fail, IDEMPOTENT, ok, READ_ONLY, type Directory, type Kit } from '../common'
import { badCursor, collectPages, isTimestampCursor, UUID_PATTERN } from './read-cursor'
import { orgOf } from './read-directory'
import { shortMoment } from './read-format'
import { compareKeys, sortKeyOf } from './read-list'
import { TaskRefOut } from './read-task'

/** my_queue (what waits for my decision), list_notifications, mark_notifications_read. */

const QUEUE_LIMIT = 30
const NOTIFICATIONS_DEFAULT = 20
const NOTIFICATIONS_MAX = 100
const LATEST_UNREAD = 5
const ID_BATCH = 500

// ---------- notifications ----------

export const NotificationOut = z.strictObject({
  id: z.string(),
  kind: z.string().describe('Вид уведомления: assigned, declined, changed, due_request, mention, …'),
  title: z.string(),
  body: z.string(),
  task_id: z.string().nullable().describe('Задача, о которой уведомление; null — уведомление не про задачу'),
  created_at: z.string(),
  read: z.boolean(),
})

/**
 * One notification for the assistant. It works with tasks only: what the bell says about the general chat,
 * groups and direct chats (the text of a message, a mention) is cut down to the kind, so that a private message
 * never reaches the assistant through the feed.
 */
export function notificationOut(item: NotificationDto) {
  const aboutTask = item.taskId !== null
  return {
    id: item.id,
    kind: item.kind,
    title: aboutTask ? item.title : (NOTIFICATION_KIND_INFO[item.kind]?.label ?? 'Уведомление'),
    body: aboutTask ? item.body : 'Это не про задачи: подробности в приложении.',
    task_id: item.taskId,
    created_at: item.createdAt,
    read: item.readAt !== null,
  }
}

/** A notification as a line of the text: the id is what mark_notifications_read takes, the task is what get_task takes. */
const notificationLine = (item: ReturnType<typeof notificationOut>) =>
  `• ${item.title}: ${item.body} (id ${item.id}${item.task_id ? `, задача ${item.task_id}` : ''})`

/** Newest first notifications of the signed-in person; `unreadOnly` drops the read ones. */
function loadNotifications(kit: Kit, limit: number, before: string | undefined, unreadOnly: boolean) {
  const { actor, services } = kit.ctx
  return collectPages(
    limit,
    before,
    async (cursor, size) => {
      const page = await services.notifications.page(actor, { before: cursor, limit: size })
      return { items: page.items, next: page.nextBefore }
    },
    (item) => !unreadOnly || item.readAt === null,
  )
}

/** An id of the app, checked the way the services check them (any uuid), with a message the assistant can act on. */
const uuid = (what: string) => z.string().trim().regex(UUID_PATTERN, `Ожидается идентификатор ${what} (uuid)`)

// ---------- my_queue ----------

const QueueTaskShape = {
  id: z.string(),
  title: z.string(),
  due_date: z.string(),
  due_time: z.string().nullable(),
  author: z.string(),
  responsible: z.string(),
  overdue: z.boolean(),
}
const QueueTaskOut = z.strictObject(QueueTaskShape)
const DeclinedTaskOut = z.strictObject({ ...QueueTaskShape, decline_comment: z.string().nullable().describe('Причина отказа') })

const DueRequestItemOut = z.strictObject({
  request_id: z.string(),
  task: QueueTaskOut,
  requested_by: z.string(),
  new_due_date: z.string(),
  new_due_time: z.string().nullable(),
  reason: z.string(),
})

const HotRequestItemOut = z.strictObject({
  id: z.string(),
  asking_task: TaskRefOut.describe('Задача, которой нужен «Горит»'),
  holder_task: TaskRefOut.describe('Горящая задача пользователя, с которой просят снять флаг'),
  requested_by: z.string(),
  comment: z.string().nullable(),
  created_at: z.string(),
})

const CountsOut = z.strictObject({
  to_accept: z.number(),
  declined: z.number(),
  due_requests: z.number(),
  hot_requests: z.number(),
  my_overdue: z.number(),
})

function inBatches<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = []
  for (let from = 0; from < items.length; from += size) batches.push(items.slice(from, from + size))
  return batches
}

const oldestFirst = <T extends { createdAt: Date }>(a: T, b: T) => a.createdAt.getTime() - b.createdAt.getTime()

/** The open requests to move the due date of these (visible) tasks, oldest first. */
async function pendingDueRequests(db: Db, taskIds: readonly string[]): Promise<DueChangeRequest[]> {
  const rows: DueChangeRequest[] = []
  for (const batch of inBatches(taskIds, ID_BATCH)) {
    rows.push(...(await db.select().from(dueChangeRequests).where(and(eq(dueChangeRequests.state, 'pending'), inArray(dueChangeRequests.taskId, batch)))))
  }
  return rows.sort(oldestFirst)
}

interface HotRequestRow {
  id: string
  taskId: string
  holderTaskId: string
  requestedBy: string
  comment: string | null
  createdAt: Date
  askingTitle: string
  holderTitle: string
}

/**
 * The open «Горит» requests against these (visible) hot tasks, oldest first. Both titles come with the row: the
 * asking task may be one the reader cannot open, and the web names it to the one who answers all the same.
 */
async function pendingHotRequests(db: Db, holderIds: readonly string[]): Promise<HotRequestRow[]> {
  const asking = alias(tasks, 'asking_task')
  const rows: HotRequestRow[] = []
  for (const batch of inBatches(holderIds, ID_BATCH)) {
    rows.push(
      ...(await db
        .select({
          id: hotRequests.id,
          taskId: hotRequests.taskId,
          holderTaskId: hotRequests.holderTaskId,
          requestedBy: hotRequests.requestedBy,
          comment: hotRequests.comment,
          createdAt: hotRequests.createdAt,
          askingTitle: asking.title,
          holderTitle: tasks.title,
        })
        .from(hotRequests)
        .innerJoin(tasks, eq(tasks.id, hotRequests.holderTaskId))
        .innerJoin(asking, eq(asking.id, hotRequests.taskId))
        .where(and(eq(hotRequests.state, 'pending'), inArray(hotRequests.holderTaskId, batch)))
        .orderBy(asc(hotRequests.createdAt))),
    )
  }
  return rows.sort(oldestFirst)
}

export function registerInboxTools(server: McpServer, kit: Kit): void {
  const { ctx, load, nameOf, dueText } = kit
  const { actor, services, db, now } = ctx

  const shortTask = (dir: Directory, task: Task) => ({
    id: task.id,
    title: task.title,
    due_date: task.dueDate,
    due_time: task.dueTime,
    author: nameOf(dir, task.authorId),
    responsible: nameOf(dir, task.responsibleId),
    overdue: isOverdue(task, now()),
  })
  const byDue = (a: Task, b: Task) => compareKeys(sortKeyOf(a), sortKeyOf(b))

  defineTool(
    server,
    kit,
    'my_queue',
    {
      title: 'Что ждёт моего решения',
      description:
        'Всё, что сейчас ждёт решения пользователя, одним ответом: to_accept — задачи, которые ему поставили и они ждут принятия (accept_task / decline_task); ' +
        'declined — его задачи, от которых отказался исполнитель (решить: переназначить, сменить срок или отменить); due_requests — запросы исполнителей на перенос срока его задач ' +
        '(decide_due_request); hot_requests — просьбы поставить «Горит» вместо его горящей задачи (decide_hot_request); my_overdue — его просроченные задачи; ' +
        'notifications — число непрочитанных уведомлений и последние непрочитанные. В каждом списке до 30 первых записей, полное число — в counts. ' +
        'Вызывай на «что у меня сегодня», «что мне нужно сделать / решить», «есть новости». Подробности задачи — get_task. У пользователя ничего не спрашивай.',
      input: {},
      output: {
        to_accept: z.array(QueueTaskOut),
        declined: z.array(DeclinedTaskOut),
        due_requests: z.array(DueRequestItemOut),
        hot_requests: z.array(HotRequestItemOut),
        my_overdue: z.array(QueueTaskOut),
        counts: CountsOut,
        notifications: z.strictObject({ unread: z.number(), latest: z.array(NotificationOut) }),
      },
      annotations: READ_ONLY,
    },
    async () => {
      const dir = await load()
      const org = orgOf(dir)
      const current = now()
      const taskById = new Map(dir.tasks.map((task) => [task.id, task]))
      const contextFor = (task: Task) => ({ org, parent: task.parentId ? taskById.get(task.parentId) : undefined })

      const toAccept = dir.tasks.filter((task) => responsibleIdsOf(task).includes(actor.id) && task.status === 'new' && task.declinedAt === null).sort(byDue)
      const declined = dir.tasks.filter((task) => task.authorId === actor.id && task.declinedAt !== null).sort(byDue)
      // Whoever declined has stepped back: such a task waits in the author's `declined`, not in the responsible's overdue.
      const overdue = dir.tasks.filter((task) => responsibleIdsOf(task).includes(actor.id) && task.declinedAt === null && isOverdue(task, current)).sort(byDue)

      // The requests I answer: on the tasks where the policy lets me decide, and the «Горит» ones against the hot tasks
      // of which I am the author (the owner and right 11 answer for all they see). One query per batch of visible tasks,
      // no card per task.
      const deciding = dir.tasks.filter((task) => allowedActions(actor, task, contextFor(task)).decideDueRequest)
      const dueRows = await pendingDueRequests(db, deciding.map((task) => task.id))
      const answersAll = hasRight(actor, 'edit_tasks')
      const holders = dir.tasks.filter((task) => task.priority === 'hot' && task.status !== 'done' &&
        (answersAll || task.authorId === actor.id) && !isScopeOnlyTaskReader(actor, task, contextFor(task)))
      const hotRows = await pendingHotRequests(db, holders.map((task) => task.id))

      const unread = await services.notifications.unread(actor)
      const latest = unread > 0 ? (await loadNotifications(kit, LATEST_UNREAD, undefined, true)).items.map(notificationOut) : []

      const dueRequests = dueRows.flatMap((row) => {
        const task = taskById.get(row.taskId)
        if (!task) return []
        return [
          {
            request_id: row.id,
            task: shortTask(dir, task),
            requested_by: nameOf(dir, row.requestedBy),
            new_due_date: row.newDueDate,
            new_due_time: row.newDueTime ? row.newDueTime.slice(0, 5) : null,
            reason: row.reason,
          },
        ]
      })
      const hotRequestItems = hotRows.map((row) => ({
        id: row.id,
        asking_task: { id: row.taskId, title: row.askingTitle },
        holder_task: { id: row.holderTaskId, title: row.holderTitle },
        requested_by: nameOf(dir, row.requestedBy),
        comment: row.comment,
        created_at: row.createdAt.toISOString(),
      }))

      const counts = {
        to_accept: toAccept.length,
        declined: declined.length,
        due_requests: dueRequests.length,
        hot_requests: hotRequestItems.length,
        my_overdue: overdue.length,
      }
      const shown = {
        to_accept: toAccept.slice(0, QUEUE_LIMIT),
        declined: declined.slice(0, QUEUE_LIMIT),
        due_requests: dueRequests.slice(0, QUEUE_LIMIT),
        hot_requests: hotRequestItems.slice(0, QUEUE_LIMIT),
        my_overdue: overdue.slice(0, QUEUE_LIMIT),
      }

      const line = (task: Task, extra = '') => `• ${task.id} «${task.title}» — срок ${dueText(task)}${extra}`
      const section = (title: string, total: number, lines: string[]) =>
        total === 0 ? [] : [`${title} (${total}${total > lines.length ? `, показаны первые ${lines.length}` : ''}):`, ...lines]
      const text = [
        ...section('Ждут вашего принятия', counts.to_accept, shown.to_accept.map((task) => line(task, `, поставил(а) ${nameOf(dir, task.authorId)}`))),
        ...section(
          'Исполнитель отказался от ваших задач — решите: переназначить, сменить срок или отменить',
          counts.declined,
          shown.declined.map((task) => line(task, `, отказался(лась) ${nameOf(dir, task.responsibleId)}: ${task.declineComment ?? 'без причины'}`)),
        ),
        ...section(
          'Просят перенести срок',
          counts.due_requests,
          shown.due_requests.map((item) => {
            const wanted = item.new_due_time ? `${item.new_due_date} ${item.new_due_time}` : item.new_due_date
            return `• ${item.task.id} «${item.task.title}» — срок ${dueText({ dueDate: item.task.due_date, dueTime: item.task.due_time })}; ${item.requested_by} просит ${wanted}: ${item.reason}`
          }),
        ),
        ...section(
          'Просят «Горит» вместо уже горящей задачи — уступить или оставить',
          counts.hot_requests,
          shown.hot_requests.map(
            (item) =>
              `• «${item.asking_task.title}» (${item.asking_task.id}) вместо «${item.holder_task.title}» (${item.holder_task.id}) — просит ${item.requested_by}${item.comment ? `: ${item.comment}` : ''}; ответить: decide_hot_request по задаче ${item.holder_task.id} (id запроса ${item.id})`,
          ),
        ),
        ...section('Ваши просроченные задачи', counts.my_overdue, shown.my_overdue.map((task) => line(task, `, поставил(а) ${nameOf(dir, task.authorId)}`))),
      ]
      if (text.length === 0) text.push('Сейчас ничего не ждёт вашего решения.')
      text.push(
        unread === 0
          ? 'Непрочитанных уведомлений нет.'
          : `Непрочитанных уведомлений: ${unread}${latest.length > 0 ? `. Последние:\n${latest.map(notificationLine).join('\n')}` : ''}`,
      )
      return ok(text.join('\n'), {
        to_accept: shown.to_accept.map((task) => shortTask(dir, task)),
        declined: shown.declined.map((task) => ({ ...shortTask(dir, task), decline_comment: task.declineComment })),
        due_requests: shown.due_requests,
        hot_requests: shown.hot_requests,
        my_overdue: shown.my_overdue.map((task) => shortTask(dir, task)),
        counts,
        notifications: { unread, latest },
      })
    },
  )

  defineTool(
    server,
    kit,
    'list_notifications',
    {
      title: 'Уведомления',
      description:
        'Лента уведомлений пользователя, как колокольчик в приложении: новые сверху, у каждого вид (kind), заголовок, текст, задача (task_id) и признак «прочитано». ' +
        'Уведомления про общий чат, группы и личные чаты показываются без текста: нейросеть с ними не работает. unread — сколько всего непрочитанных. ' +
        'Вызывай на «что нового», «есть уведомления»; unread_only=true — только непрочитанные. По умолчанию 20 штук; если has_more — вызови снова с cursor=next_cursor. ' +
        'Отметить прочитанными — mark_notifications_read. У пользователя ничего не спрашивай.',
      input: {
        unread_only: z.boolean().optional().describe('true — только непрочитанные'),
        limit: z.number().int().min(1).max(NOTIFICATIONS_MAX).default(NOTIFICATIONS_DEFAULT).describe(`Сколько уведомлений вернуть (1–${NOTIFICATIONS_MAX}, по умолчанию ${NOTIFICATIONS_DEFAULT})`),
        cursor: z.string().trim().max(100).optional().describe('next_cursor из прошлого ответа этого инструмента, чтобы получить более старые уведомления'),
      },
      output: { notifications: z.array(NotificationOut), unread: z.number(), has_more: z.boolean(), next_cursor: z.string().nullable() },
      annotations: READ_ONLY,
    },
    async ({ unread_only, limit, cursor }) => {
      if (cursor && !isTimestampCursor(cursor)) return badCursor('list_notifications')
      const unread = await services.notifications.unread(actor)
      const found = await loadNotifications(kit, limit, cursor, unread_only === true)
      const notifications = found.items.map(notificationOut)
      if (notifications.length === 0 && found.next === null) {
        return ok(cursor ? 'Более старых уведомлений нет.' : unread_only ? 'Непрочитанных уведомлений нет.' : 'Уведомлений нет.', {
          notifications: [],
          unread,
          has_more: false,
          next_cursor: null,
        })
      }
      const lines = notifications.map((item) => `${item.read ? '' : '[не прочитано] '}${shortMoment(item.created_at)} — ${item.title}: ${item.body} (id ${item.id}${item.task_id ? `, задача ${item.task_id}` : ''})`)
      const more = found.next ? `\nЕсть ещё более старые — вызови list_notifications с cursor=${found.next}.` : ''
      return ok(`Непрочитанных: ${unread}. Уведомления, новые сверху (время московское):\n${lines.join('\n')}${more}`, {
        notifications,
        unread,
        has_more: found.next !== null,
        next_cursor: found.next,
      })
    },
  )

  defineTool(
    server,
    kit,
    'mark_notifications_read',
    {
      title: 'Отметить уведомления прочитанными',
      description:
        'Отмечает уведомления пользователя прочитанными. Передай ровно одно: ids — конкретные уведомления из list_notifications; task_id — все уведомления по одной задаче; ' +
        'all=true — все уведомления сразу (как «прочитать всё» в приложении, в том числе из чатов). Повторный вызов ничего не меняет. ' +
        'Вызывай, когда пользователь просит отметить прочитанным или «очистить уведомления»; сам, без просьбы, ничего не отмечай.',
      input: {
        ids: z.array(uuid('уведомления')).min(1).max(200).optional().describe('Уведомления из list_notifications (до 200)'),
        task_id: uuid('задачи').optional().describe('Отметить все уведомления по этой задаче'),
        all: z.boolean().optional().describe('true — отметить все уведомления'),
      },
      output: { unread: z.number().describe('Сколько уведомлений осталось непрочитанными') },
      annotations: IDEMPOTENT,
    },
    async ({ ids, task_id, all }) => {
      if ([ids !== undefined, task_id !== undefined, all === true].filter(Boolean).length !== 1) {
        return fail('Укажите ровно одно: ids (список уведомлений), task_id (все уведомления по задаче) или all=true (все уведомления).', {
          code: 'validation',
          category: 'validation',
        })
      }
      await services.notifications.markRead(actor, ids ? { ids } : task_id ? { taskId: task_id } : {})
      const unread = await services.notifications.unread(actor)
      return ok(`Отмечено прочитанным. Осталось непрочитанных уведомлений: ${unread}.`, { unread })
    },
  )
}
