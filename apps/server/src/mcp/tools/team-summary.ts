import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateString, moscowParts, responsibleIdsOf } from '@task-manager/shared/model'
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm'
import { z } from 'zod'
import { dailyReportDays, taskProgressEntries, taskProgressModes, tasks, users } from '../../db/schema'
import { currentActor } from '../../modules/admin/guards'
import { visibleChatTasks } from '../../modules/chats/visibility'
import { canReadDailyReports, toDays } from '../../modules/daily-reports/service'
import { loadOrg } from '../../modules/org/org'
import { assignedTo } from '../../modules/tasks/repository'
import { defineTool, fail, ok, READ_ONLY, type Kit } from '../common'
import { badCursor, decodeCursor, encodeCursor } from './read-cursor'

const DAY_MS = 86_400_000
const MAX_DAYS = 31
const EXAMPLES = 4
const date = DateString.refine(value => value >= '0001-01-01')
const cursorSchema = z.strictObject({ viewer: z.uuid(), from: date, to: date, after: z.uuid() })
const ref = z.strictObject({ task_id: z.string(), title: z.string(), url: z.string() })
const count = z.number().int().nonnegative()
const person = z.strictObject({
  user_id: z.string(), name: z.string(), submitted_dates: z.array(date), awaiting_report_dates: z.array(date),
  reported_items: count, report_examples: z.array(ref.extend({ date, own_item: z.boolean() })),
  completed: count, completed_examples: z.array(ref.extend({ date })),
  staged: count, without_updates: count, unchanged: count,
  progress_examples: z.array(ref.extend({
    before_percent: z.number().nullable(), end_percent: z.number().nullable(),
    last_date: date.nullable(), days_recorded: count, changed: z.boolean().nullable(),
  })),
})

type Entry = Pick<typeof taskProgressEntries.$inferSelect, 'date' | 'percent'>

/** The input is newest first. An unknown baseline is different from zero or proof of inactivity. */
function progressInPeriod(entries: Entry[], from: string) {
  const within = entries.filter(row => row.date >= from)
  const baseline = entries[within.length]?.percent ?? null
  const last = entries[0]
  return {
    before_percent: baseline, end_percent: last?.percent ?? null,
    last_date: last?.date ?? null, days_recorded: within.length,
    changed: !within.length || (baseline === null && within.length === 1)
      ? null : within.some(row => row.percent !== (baseline ?? last!.percent)),
  }
}

async function teamPage(kit: Kit, from: string, to: string, limit: number, after?: string) {
  const { ctx } = kit
  const start = new Date(from + 'T00:00:00+03:00')
  const until = new Date(Date.parse(to + 'T00:00:00+03:00') + DAY_MS)
  const refOf = (task: { id: string; title: string }) => ({
    task_id: task.id, title: task.title, url: kit.taskUrl(task.id),
  })
  return ctx.db.transaction(async tx => {
    const actor = await currentActor(tx, ctx.actor)
    const org = await loadOrg(tx)
    // Report access follows the management tree even for admins who can see all tasks.
    const audience = (await tx.select({ id: users.id, first: users.firstName, last: users.lastName })
      .from(users).where(isNull(users.disabledAt)).orderBy(asc(users.id)))
      .filter(user => canReadDailyReports(org, actor, user.id))
    const page = audience.filter(user => !after || user.id > after).slice(0, limit)
    const ids = page.map(user => user.id)
    const days = await tx.select().from(dailyReportDays)
      .where(and(inArray(dailyReportDays.userId, ids), gte(dailyReportDays.date, from), lte(dailyReportDays.date, to)))
      .orderBy(desc(dailyReportDays.date))
    const submitted = days.filter(day => day.reportId !== null)
    const reports = await toDays(tx, submitted, false, { actor, org })

    // Include currently staged work and historical marks even when the mode has since been switched off.
    const marked = tx.select({ id: taskProgressEntries.taskId }).from(taskProgressEntries)
      .where(and(gte(taskProgressEntries.date, from), lte(taskProgressEntries.date, to)))
    const candidates = await tx.select({ id: tasks.id, enabled: taskProgressModes.enabled, changedAt: taskProgressModes.changedAt })
      .from(tasks).leftJoin(taskProgressModes, eq(tasks.id, taskProgressModes.taskId))
      .where(and(assignedTo(tx, tasks, ids), eq(tasks.cancelled, false), lt(tasks.createdAt, until),
        or(gte(tasks.completedAt, start), isNull(tasks.completedAt)),
        or(eq(taskProgressModes.enabled, true), inArray(tasks.id, marked),
          and(gte(tasks.completedAt, start), lt(tasks.completedAt, until)))))
    const visible = await visibleChatTasks(tx, actor, candidates.map(task => task.id), org)
    const selected = candidates.flatMap(candidate => {
      const task = visible.get(candidate.id)
      if (!task) return []
      const active = !task.declinedAt && (task.status === 'new' || task.status === 'in_progress')
      const enabled = active && candidate.enabled && candidate.changedAt && candidate.changedAt < until
      return [{ task, enabled }]
    })
    const taskIds = selected.map(({ task }) => task.id)
    const history = new Map<string, Entry[]>()
    if (taskIds.length) {
      const fields = { taskId: taskProgressEntries.taskId, date: taskProgressEntries.date, percent: taskProgressEntries.percent }
      const match = inArray(taskProgressEntries.taskId, taskIds)
      const period = await tx.select(fields).from(taskProgressEntries)
        .where(and(match, gte(taskProgressEntries.date, from), lte(taskProgressEntries.date, to)))
        .orderBy(desc(taskProgressEntries.date))
      const previous = await tx.selectDistinctOn([taskProgressEntries.taskId], fields).from(taskProgressEntries)
        .where(and(match, lt(taskProgressEntries.date, from)))
        .orderBy(taskProgressEntries.taskId, desc(taskProgressEntries.date))
      for (const entry of [...period, ...previous]) {
        const list = history.get(entry.taskId) ?? []
        list.push(entry)
        history.set(entry.taskId, list)
      }
    }

    const people = page.map(user => {
      const mine = days.filter(day => day.userId === user.id)
      const items = reports.flatMap((day, i) => {
        if (submitted[i]!.userId !== user.id || !day.report) return []
        return [
          ...day.report.workedTasks.map(task => ({ ...refOf(task), date: day.date, own_item: false })),
          ...day.report.ownItems.map(item => ({ ...refOf({ id: item.taskId, title: item.title }), date: day.date, own_item: true })),
        ]
      })
      const assigned = selected.filter(({ task }) => responsibleIdsOf(task).includes(user.id))
      const completed = assigned.flatMap(({ task }) => {
        if (task.status !== 'done' || !task.completedAt) return []
        const date = moscowParts(new Date(task.completedAt)).date
        return date >= from && date <= to ? [{ ...refOf(task), date }] : []
      }).sort((a, b) => b.date.localeCompare(a.date) || a.task_id.localeCompare(b.task_id))
      const progress = assigned.flatMap(({ task, enabled }) => {
        const info = progressInPeriod(history.get(task.id) ?? [], from)
        if (!info.days_recorded && !enabled) return []
        return [{ ...refOf(task), ...info }]
      }).sort((a, b) => a.days_recorded - b.days_recorded || a.task_id.localeCompare(b.task_id))
      return {
        user_id: user.id, name: [user.first, user.last].join(' ').trim(),
        submitted_dates: mine.filter(day => day.reportId).map(day => day.date),
        awaiting_report_dates: mine.filter(day => !day.reportId).map(day => day.date),
        reported_items: items.length, report_examples: items.slice(0, EXAMPLES),
        completed: completed.length, completed_examples: completed.slice(0, EXAMPLES),
        staged: progress.length, without_updates: progress.filter(task => !task.days_recorded).length,
        unchanged: progress.filter(task => task.changed === false).length, progress_examples: progress.slice(0, EXAMPLES),
      }
    })
    const last = page.at(-1)
    return {
      from, to, total_people: audience.length, people,
      next_cursor: last && last.id !== audience.at(-1)?.id ? encodeCursor({ viewer: actor.id, from, to, after: last.id }) : null,
    }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

export function registerTeamSummaryTool(server: McpServer, kit: Kit) {
  const name = 'get_team_summary'
  defineTool(server, kit, name, {
    title: 'Сводка работы команды за период', annotations: READ_ONLY, strictInput: true,
    description: 'Собственнику доступна вся активная команда, остальным — они сами и их подчинённые. '
      + 'Укажи from/to включительно по Москве, до 31 дня за запрос. Более длинный период разбей по датам. '
      + 'Пройди все страницы next_cursor. Отчёты и видимые задачи по текущим ответственным, общая задача учитывается у каждого. '
      + 'До четырёх примеров отчётов, завершений и четырёх общих примеров прогресса. Для подробностей используй get_daily_reports, get_task_progress и list_tasks. '
      + 'awaiting_report_dates — есть напоминание без ответа. without_updates — активные сейчас задачи с включённым до конца периода режимом без отметок за период, unchanged — с отметками без изменения процента. '
      + 'Сделай выводы по фактам. Отсутствие отметок само по себе не доказывает простой.',
    input: { from: date, to: date, limit: z.number().int().min(1).max(5).default(5), cursor: z.string().min(1).max(600).optional() },
    output: { from: date, to: date, total_people: count, people: z.array(person), next_cursor: z.string().nullable() },
  }, async ({ from, to, limit, cursor }) => {
    if (from > to || Date.parse(to) - Date.parse(from) >= MAX_DAYS * DAY_MS) {
      return fail('Укажите период от 1 до 31 дня включительно.', { code: 'validation', category: 'validation', field: 'to' })
    }
    const edge = cursor ? cursorSchema.safeParse(decodeCursor(cursor)).data : undefined
    if (cursor && (!edge || edge.viewer !== kit.ctx.actor.id || edge.from !== from || edge.to !== to)) return badCursor(name)
    const data = await teamPage(kit, from, to, limit, edge?.after)
    return ok('Сводка по доступным данным. До четырёх примеров каждой группы.\n' + JSON.stringify(data), data)
  })
}
