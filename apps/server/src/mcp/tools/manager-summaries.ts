import { DateString, monthBounds, moscowParts, weekBounds, type ManagerSummaryPayload, type ManagerSummaryTask } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { chats, messages } from '../../db/schema'
import { currentActor } from '../../modules/admin/guards'
import { audienceOf } from '../../modules/chats/audience'
import { summaryMessagesFor } from '../../modules/manager-summaries/delivery'
import { defineTool, ok, READ_ONLY, type Kit } from '../common'
import { badCursor, decodeCursor, encodeCursor } from './read-cursor'

const periodField = z.enum(['week', 'month'])
const cursorKey = z.strictObject({ period: periodField, from: DateString, taskId: z.uuid(), completedAt: z.iso.datetime() })
const toolName = 'get_my_manager_summary'
const taskOut = z.object({
  taskId: z.string(), title: z.string(), assignees: z.array(z.object({ id: z.string(), name: z.string() })),
  authorName: z.string(), personal: z.boolean(), completedAt: z.string(), result: z.string().nullable(),
  events: z.array(z.object({ at: z.string(), text: z.string() })), url: z.string(), after_previous_summary: z.boolean(),
})

function taskText(task: z.infer<typeof taskOut>): string {
  const history = task.events.map(event => `${event.at} ${event.text}`).join(', ')
  return [
    `${task.title} — ${task.completedAt}. ${task.url}`,
    task.after_previous_summary && 'После прошлой сводки.',
    `Ответственные — ${task.assignees.map(person => person.name).join(', ')}. Постановщик — ${task.authorName}.`,
    task.personal && 'Поставил лично.',
    task.result && `Результат — ${task.result}`,
    history && `История — ${history}`,
  ].filter(Boolean).join('\n')
}

type TaskKey = Pick<ManagerSummaryTask, 'completedAt' | 'taskId'>
function countsByAssignee(tasks: ManagerSummaryTask[]) {
  const people = new Map<string, { id: string; name: string; count: number }>()
  for (const task of tasks) {
    for (const person of new Map(task.assignees.map(person => [person.id, person])).values()) {
      const existing = people.get(person.id)
      if (existing) existing.count++
      else people.set(person.id, { ...person, count: 1 })
    }
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

function byCompletion(a: TaskKey, b: TaskKey): number {
  return b.completedAt.localeCompare(a.completedAt) || a.taskId.localeCompare(b.taskId)
}

export function registerManagerSummaryTools(server: McpServer, kit: Kit): void {
  const { ctx } = kit
  defineTool(server, kit, toolName, {
    title: 'Моя сводка руководителя', annotations: READ_ONLY, strictInput: true,
    description: 'Читает доставленную в личный чат недельную или месячную сводку текущего пользователя. '
      + 'Без at возвращает последнюю доставленную сводку выбранного вида. at — календарная дата отчётной недели или месяца по Москве. '
      + 'Для продолжения передай next_cursor в cursor с тем же period. Учитываются текущие права на задачи.',
    input: { period: periodField, at: DateString.optional(), cursor: z.string().min(1).max(600).optional(),
      limit: z.number().int().min(1).max(20).default(10) },
    output: { summary: z.object({ period: periodField, from: z.string(), to: z.string(), scheduled_at: z.string(),
      delivered_at: z.string(), total_tasks: z.number().int(), tasks: z.array(taskOut),
      by_assignee: z.array(z.object({ id: z.string(), name: z.string(), count: z.number().int() })) }).nullable(),
      next_cursor: z.string().nullable() },
  }, async ({ period, at, cursor, limit }) => {
    const requestedFrom = at && (period === 'week' ? weekBounds(at) : monthBounds(at)).from
    const edge = cursor ? cursorKey.safeParse(decodeCursor(cursor)).data : undefined
    if (cursor && (!edge || edge.period !== period || (requestedFrom && edge.from !== requestedFrom))) return badCursor(toolName)
    const from = requestedFrom ?? edge?.from
    const delivered = await ctx.db.transaction(async tx => {
      const actor = await currentActor(tx, ctx.actor)
      const [chat] = await tx.select({ id: chats.id }).from(chats)
        .where(and(eq(chats.kind, 'summaries'), eq(chats.createdBy, actor.id)))
      if (!chat || !(await audienceOf(tx, chat.id))?.sees(actor)) return null
      const rows = await tx.select().from(messages).where(and(eq(messages.chatId, chat.id),
        eq(messages.kind, 'manager_summary'), sql`${messages.payload}->>'period' = ${period}`,
        from ? sql`${messages.payload}->>'from' = ${from}` : undefined))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(1)
      const [message] = await summaryMessagesFor(tx, actor, rows)
      return message && { payload: message.payload as ManagerSummaryPayload, deliveredAt: message.createdAt }
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
    if (!delivered) return ok('Доставленной сводки за этот период пока нет.', { summary: null, next_cursor: null })

    const report = delivered.payload
    const people = countsByAssignee(report.tasks)
    const ordered = report.tasks.sort(byCompletion)
    const remaining = edge ? ordered.filter(task => byCompletion(task, edge) > 0) : ordered
    const tasks = []
    const lines = [`${period === 'week' ? 'Недельная' : 'Месячная'} сводка за ${report.from} — ${report.to}. Завершено задач: ${report.tasks.length}.`]
    if (people.length) lines.push('Завершено по исполнителям\n' + people.map(person => `${person.name} — ${person.count}`).join('\n'))
    let pageLength = 0
    for (const task of remaining.slice(0, limit)) {
      const item = { ...task, url: kit.taskUrl(task.taskId),
        after_previous_summary: period === 'week' && moscowParts(new Date(task.completedAt)).date < report.from }
      const line = taskText(item)
      if (tasks.length && pageLength + line.length > 24_000) break
      lines.push(line)
      tasks.push(item)
      pageLength += line.length
    }
    const last = tasks.at(-1)
    const next = last && tasks.length < remaining.length
      ? encodeCursor({ period, from: report.from, taskId: last.taskId, completedAt: last.completedAt }) : null
    if (next) lines.push(`Следующая страница: next_cursor=${next}`)
    return ok(lines.join('\n\n'), { summary: { period, from: report.from, to: report.to, scheduled_at: report.scheduledAt,
      delivered_at: delivered.deliveredAt, total_tasks: report.tasks.length, by_assignee: people, tasks }, next_cursor: next })
  })
}
