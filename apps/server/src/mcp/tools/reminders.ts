import { ReminderInstant, TASK_REMINDER_COMMENT_MAX, TASK_REMINDER_STATES, type TaskReminderDto } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TaskReminderService } from '../../modules/task-reminders/service'
import { defineTool, DESTRUCTIVE, IDEMPOTENT, ok, once, READ_ONLY, requestIdField, taskIdField, WRITE, type Kit } from '../common'

const ReminderOut = z.strictObject({ id: z.string(), task_id: z.string(), remind_at: z.string(), comment: z.string().nullable(), state: z.enum(TASK_REMINDER_STATES), updated_at: z.string(), url: z.string() })
const reminderId = z.string().uuid().describe('ID вашего напоминания из list_my_task_reminders; у пользователя не спрашивать')
const comment = z.string().trim().max(TASK_REMINDER_COMMENT_MAX).nullable().describe('Личный комментарий; null очищает его. Не публикуется в чате задачи')

export function registerReminderTools(server: McpServer, kit: Kit): void {
  const service = new TaskReminderService(kit.ctx.db, kit.ctx.now)
  const actor = kit.ctx.actor
  const output = (row: TaskReminderDto) => ({ id: row.id, task_id: row.taskId, remind_at: row.remindAt, comment: row.comment, state: row.state, updated_at: row.updatedAt, url: kit.taskUrl(row.taskId) })
  const line = (row: TaskReminderDto) => `Напоминание ${row.id}; задача ${row.taskId}; время ${row.remindAt}; состояние ${row.state}; updated_at ${row.updatedAt}${row.comment ? `; ваш комментарий: ${row.comment}` : ''}; ${kit.taskUrl(row.taskId)}`
  const reply = (text: string, row: TaskReminderDto) => ok(`${text}\n${line(row)}`, { reminder: output(row) })
  // Store only a content-free execution receipt: a retry never discloses an edited/deleted private note.
  const onceOptions = { receiptOnly: true } as const
  defineTool(server, kit, 'create_task_reminder', {
    title: 'Напомнить себе о задаче', strictInput: true,
    description: 'Ставит личное одноразовое напоминание текущему пользователю: только если он ответственный или соисполнитель новой задачи либо задачи в работе. Одно активное на человека и задачу. remind_at — точное будущее ISO-время с часовым поясом, например 2026-11-18T10:30:00+03:00. Дату относительно «завтра» считай от свежего get_context по Москве. Если время не названо, уточни только его. Комментарий необязательный и личный. Срок и статус задачи не меняются. Это не немедленный remind_task другому исполнителю. Сервер приложения отправит уведомление; чат с нейросетью может быть закрыт. Повтор после обрыва — с тем же request_id.',
    input: { task_id: taskIdField, remind_at: ReminderInstant, comment: comment.optional(), request_id: requestIdField },
    output: { reminder: ReminderOut }, annotations: WRITE,
  }, ({ task_id, remind_at, comment, request_id }) => once(kit, 'create_task_reminder', request_id, async () =>
    reply('Личное напоминание сохранено.', await service.create(actor, task_id, { remindAt: remind_at, comment })), onceOptions))

  defineTool(server, kit, 'list_my_task_reminders', {
    title: 'Мои личные напоминания', strictInput: true,
    description: 'Показывает только напоминания текущего пользователя, по умолчанию активные. Не раскрывает чужие личные комментарии, в том числе администратору. task_id берётся из list_tasks/get_task. Для следующих страниц передай next_cursor; ID, updated_at и время бери из этого ответа.',
    input: { task_id: z.string().uuid().optional(), state: z.enum(TASK_REMINDER_STATES).default('pending'), cursor: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).default(50) },
    output: { reminders: z.array(ReminderOut), next_cursor: z.string().nullable() }, annotations: READ_ONLY,
  }, async ({ task_id, state, cursor, limit }) => {
    const page = await service.list(actor, { taskId: task_id, state, cursor, limit })
    return ok((page.items.length ? page.items.map(line).join('\n') : 'Личных напоминаний не найдено.') + (page.nextCursor ? `\nnext_cursor: ${page.nextCursor}` : ''),
      { reminders: page.items.map(output), next_cursor: page.nextCursor })
  })

  defineTool(server, kit, 'update_task_reminder', {
    title: 'Изменить своё напоминание', strictInput: true,
    description: 'Меняет время или личный комментарий только вашего активного напоминания. Передай точные reminder_id и expected_updated_at из list_my_task_reminders. Остальные поля не передавай; comment=null убирает комментарий. При конфликте перечитай напоминание и уточни намерение, не затирай новое состояние автоматически. Повтор после обрыва — с тем же request_id.',
    input: { reminder_id: reminderId, remind_at: ReminderInstant.optional(), comment: comment.optional(), expected_updated_at: ReminderInstant, request_id: requestIdField },
    output: { reminder: ReminderOut }, annotations: IDEMPOTENT,
  }, ({ reminder_id, remind_at, comment, expected_updated_at, request_id }) => once(kit, 'update_task_reminder', request_id, async () =>
    reply('Личное напоминание изменено.', await service.update(actor, reminder_id, { remindAt: remind_at, comment, expectedUpdatedAt: expected_updated_at })), onceOptions))

  defineTool(server, kit, 'cancel_task_reminder', {
    title: 'Отменить своё напоминание', strictInput: true,
    description: 'Отменяет только ваше активное напоминание, сохраняя саму задачу. reminder_id и expected_updated_at возьми из list_my_task_reminders. Если напоминание уже сработало, отправленное уведомление не отзывается. Повтор после обрыва — с тем же request_id.',
    input: { reminder_id: reminderId, expected_updated_at: ReminderInstant, request_id: requestIdField },
    output: { reminder: ReminderOut }, annotations: DESTRUCTIVE,
  }, ({ reminder_id, expected_updated_at, request_id }) => once(kit, 'cancel_task_reminder', request_id, async () =>
    reply('Личное напоминание отменено.', await service.cancel(actor, reminder_id, { expectedUpdatedAt: expected_updated_at })), onceOptions))
}
