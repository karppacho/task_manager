import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateString } from '@task-manager/shared/model'
import { z } from 'zod'
import { summarizeDay, summaryText } from '../../modules/telegram/summary'
import { defineTool, ok, READ_ONLY, type Kit } from '../common'
import { orgOf } from './read-directory'

/** daily_summary: what was completed and what became overdue on a day, among the tasks the user sees. */

const SummaryTaskOut = z.strictObject({
  id: z.string(),
  title: z.string(),
  responsible: z.string(),
  due_date: z.string(),
  due_time: z.string().nullable(),
  url: z.string().describe('Ссылка на задачу в приложении'),
})

export function registerSummaryTool(server: McpServer, kit: Kit): void {
  const { ctx, load, nameOf, taskUrl } = kit

  defineTool(
    server,
    kit,
    'daily_summary',
    {
      title: 'Сводка за день',
      description:
        'Что за день завершено и что просрочено: задачи со ссылками, только те, которые видит пользователь. Текст — тот же, что в сводке Telegram в 18:00. ' +
        'У собственника — только задачи, где постановщик или ответственный директор. «Просрочено» — задачи, у которых срок прошёл в этот день и которые так и не завершены (по правилу уведомлений: без времени — в 09:00 следующего дня). ' +
        'Вызывай на вопросы «что сегодня закрыто и просрочено?», «сводка за день», «что вчера завершили?». Дату не спрашивай: по умолчанию сегодня по Москве, вчера — date.',
      input: {
        date: DateString.optional().describe('День, YYYY-MM-DD (по Москве); по умолчанию сегодня'),
      },
      output: {
        date: z.string().describe('День сводки, YYYY-MM-DD'),
        completed: z.array(SummaryTaskOut).describe('Завершённые в этот день (отменённые не считаются)'),
        overdue: z.array(SummaryTaskOut).describe('Просроченные в этот день и ещё открытые'),
      },
      annotations: READ_ONLY,
    },
    async ({ date }) => {
      const dir = await load()
      const summary = summarizeDay({
        tasks: dir.tasks,
        org: orgOf(dir),
        viewerId: ctx.actor.id,
        viewerIsOwner: ctx.actor.role === 'owner',
        now: ctx.now(),
        date,
      })
      const text = summaryText(summary, (id) => nameOf(dir, id), ctx.publicUrl, 'text')
      const out = (tasks: typeof summary.completed) =>
        tasks.map((task) => ({
          id: task.id,
          title: task.title,
          responsible: nameOf(dir, task.responsibleId),
          due_date: task.dueDate,
          due_time: task.dueTime,
          url: taskUrl(task.id),
        }))
      return ok(text, { date: summary.date, completed: out(summary.completed), overdue: out(summary.overdue) })
    },
  )
}
