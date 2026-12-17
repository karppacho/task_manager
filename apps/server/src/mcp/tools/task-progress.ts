import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateString, moscowParts, UpdateTaskProgressInput, type TaskProgressResponse } from '@task-manager/shared/model'
import { z } from 'zod'
import { getTaskProgress, updateTaskProgress } from '../../modules/tasks/progress-service'
import { defineTool, fail, IDEMPOTENT, ok, once, READ_ONLY, requestIdField, type Kit } from '../common'

const taskId = z.uuid().describe('Полный UUID задачи из get_task или list_tasks.')
const percent = z.number().int().min(0).max(100)
const entry = z.strictObject({
  date: DateString, percent, recorded_by: z.string().nullable(), recorded_at: z.string(),
})
const output = {
  task_id: z.string(), url: z.string(), enabled: z.boolean(), today: DateString,
  can_set_mode: z.boolean(), can_record: z.boolean(), history: z.array(entry), next_before: DateString.nullable(),
}

function reply(kit: Kit, id: string, value: TaskProgressResponse, before?: string) {
  const rows = value.history.filter(row => !before || row.date < before)
  const history = rows.slice(0, 31).map(row => ({
    date: row.date, percent: row.percent, recorded_by: row.recordedBy, recorded_at: row.recordedAt,
  }))
  const data = {
    task_id: id, url: kit.taskUrl(id), enabled: value.enabled, today: value.today,
    can_set_mode: value.canSetMode, can_record: value.canRecord, history,
    next_before: rows.length > history.length ? history.at(-1)!.date : null,
  }
  return ok('Поэтапный режим ' + (value.enabled ? 'включён' : 'выключен') + '. Отметки по дням по Москве.\n' + JSON.stringify(data), data)
}

export function registerProgressTools(server: McpServer, kit: Kit) {
  const { ctx } = kit
  defineTool(server, kit, 'get_task_progress', {
    title: 'Прогресс задачи по дням', annotations: READ_ONLY, strictInput: true,
    description: 'Показывает поэтапный режим и ручные отметки ответственных отдельно от чек-листа. '
      + 'До 31 отметки от новых к старым. Для продолжения передай next_before в before. Выключение режима сохраняет историю.',
    input: { task_id: taskId, before: DateString.optional() }, output,
  }, async ({ task_id, before }) => reply(kit, task_id, await getTaskProgress(ctx.db, ctx.actor, task_id, ctx.now()), before))

  defineTool(server, kit, 'set_task_progress', {
    title: 'Отметить прогресс задачи', annotations: IDEMPOTENT, strictInput: true,
    description: 'Только по явной просьбе. Сначала получи get_task_progress, передай today в date. '
      + 'Ответственный указывает общий percent 0–100 за сегодня по Москве. Новая отметка заменяет итог дня. 100% не закрывает задачу. '
      + 'Для включения передай enabled=true (можно вместе с percent), для выключения только enabled=false. Режим также доступен постановщику. Новое действие — новый request_id. После обрыва повтори с тем же ключом.',
    input: { task_id: taskId, request_id: requestIdField.unwrap(), date: DateString, enabled: z.boolean().optional(), percent: percent.optional() }, output,
  }, async ({ task_id, date, request_id, ...args }) => {
    const now = ctx.now()
    if (date !== moscowParts(now).date) return fail('Отметка доступна только за сегодня по Москве. Заново получите get_task_progress.', {
      code: 'conflict', category: 'conflict', field: 'date',
    })
    const change = UpdateTaskProgressInput.safeParse(args)
    if (!change.success) return fail('Передайте режим или процент. При выключении режима процент указывать нельзя.', {
      code: 'validation', category: 'validation', field: 'enabled',
    })
    return once(kit, 'set_task_progress', request_id, async () => {
      const result = await updateTaskProgress(ctx.db, ctx.actor, task_id, change.data, now, ctx.credential)
      return reply(kit, task_id, result)
    }, { receiptOnly: true })
  })
}
