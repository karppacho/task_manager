import {
  DateString, EFFICIENCY_MIN_SAMPLE, moscowParts, type DailyReportDay, type UserDto,
} from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { currentActor } from '../../modules/admin/guards'
import { canReadDailyReports, loadVisibleDailyReports } from '../../modules/daily-reports/service'
import { loadOrg, loadUserDtos } from '../../modules/org/org'
import { loadEfficiency } from '../../modules/pulse/efficiency-service'
import { defineTool, fail, fullName, isSelf, matchPerson, ok, READ_ONLY, toCandidate, type Kit } from '../common'
import { badCursor, decodeCursor, encodeCursor, UUID_PATTERN } from './read-cursor'

const DAY_MS = 86_400_000
const MAX_REPORT_DAYS = 31
const MAX_REPORT_DETAILS = 24
const readSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const
const dateField = DateString.refine(date => date >= '0001-01-01', 'Дата должна быть не ранее 0001-01-01')
const employeeField = z.string().trim().min(1).max(200).optional()
  .describe('ФИО, логин, идентификатор из list_people или «я» для текущего пользователя.')
const cursorField = z.string().min(1).max(600).optional()
  .describe('next_cursor из предыдущего ответа этой команды.')
const dailyCursor = z.strictObject({
  viewer: z.uuid(), employee: z.uuid(), from: dateField, to: dateField,
  date: dateField, item: z.string().regex(/^[01]:[0-9a-f-]{36}$/).optional(),
})
const efficiencyCursor = z.strictObject({ viewer: z.uuid(), to: dateField, after: z.uuid() })
const employeeOut = z.strictObject({ id: z.uuid(), name: z.string(), url: z.string() })
const reportTaskOut = z.strictObject({ task_id: z.uuid(), title: z.string(), url: z.string() })
const ownItemOut = reportTaskOut.extend({ due_date: dateField, status: z.enum(['active', 'completed']) })
const reportOut = z.strictObject({
  date: dateField,
  updated_at: z.iso.datetime(),
  worked_tasks: z.array(reportTaskOut),
  own_items: z.array(ownItemOut),
  continued: z.boolean(),
  has_more_details: z.boolean(),
})
const efficiencyOut = employeeOut.extend({
  percent: z.number().int().min(0).max(100).nullable(),
  accepted: z.number().int().nonnegative(),
  first_on_time: z.number().int().nonnegative(),
  reworked_on_time: z.number().int().nonnegative(),
  late: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
  low_sample: z.boolean(),
})

function selectEmployee(
  input: string, pool: readonly UserDto[], viewerId: string,
): { employee: UserDto } | { error: ReturnType<typeof fail> } {
  const selector = isSelf(input) ? viewerId : UUID_PATTERN.test(input) ? input.toLowerCase() : input
  const match = matchPerson(selector, pool)
  if (match.ok) return { employee: match.user }
  if (match.reason === 'ambiguous') {
    const candidates = match.candidates.slice(0, 5).map(toCandidate)
    return { error: fail(
      `Подходят несколько сотрудников: ${candidates.map(person => `${person.name} (${person.id})`).join(', ')}. Уточните, кого имеет в виду пользователь.`,
      { code: 'ambiguous_person', category: 'validation', field: 'employee', candidates },
    ) }
  }
  return { error: fail('Сотрудник не найден или данные по нему вам недоступны.',
    { code: 'not_found', category: 'not_found', field: 'employee' }) }
}

const profileUrl = (publicUrl: string, id: string) => `${publicUrl}/?employee=${id}&employeeTab=profile`
const personRef = (person: UserDto, url: string) => ({ id: person.id, name: fullName(person), url })

type DailyCursor = z.infer<typeof dailyCursor>
type ReportOut = z.infer<typeof reportOut>
type ReportItem = { key: string } & (
  { kind: 'worked'; value: z.infer<typeof reportTaskOut> }
  | { kind: 'own'; value: z.infer<typeof ownItemOut> }
)

function reportPage(days: DailyReportDay[], edge: DailyCursor | undefined, limit: number, taskUrl: Kit['taskUrl']) {
  const reports: ReportOut[] = []
  let edgeItem: string | undefined
  let hasMore = false
  let remaining = MAX_REPORT_DETAILS
  for (const { date, report } of days) {
    if (!report) continue
    const previousItem = edge?.date === date ? edge.item : undefined
    const items: ReportItem[] = [
      ...report.workedTasks.map(({ id, title }) => ({
        kind: 'worked' as const, key: `0:${id}`, value: { task_id: id, title, url: taskUrl(id) },
      })),
      ...report.ownItems.map(({ taskId, title, dueDate, status }) => ({
        kind: 'own' as const, key: `1:${taskId}`, value: { task_id: taskId, title, due_date: dueDate, status, url: taskUrl(taskId) },
      })),
    ]
    // The ordering key survives task removals and permission changes between pages.
    const available = items.filter(item => !previousItem || item.key > previousItem)
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    if (previousItem && available.length === 0) continue
    if (reports.length === limit || (remaining === 0 && available.length > 0)) {
      hasMore = true
      break
    }
    const page = available.slice(0, remaining)
    const hasMoreDetails = page.length < available.length
    reports.push({
      date, updated_at: report.updatedAt,
      worked_tasks: page.flatMap(item => item.kind === 'worked' ? [item.value] : []),
      own_items: page.flatMap(item => item.kind === 'own' ? [item.value] : []),
      continued: previousItem !== undefined, has_more_details: hasMoreDetails,
    })
    remaining -= page.length
    if (hasMoreDetails) {
      edgeItem = page.at(-1)?.key
      hasMore = true
      break
    }
  }
  const last = reports.at(-1)
  return { reports, next: hasMore && last ? { date: last.date, item: edgeItem } : null }
}

function reportText(report: ReportOut): string {
  return [
    `${report.date}${report.continued ? ' (продолжение)' : ''}`,
    ...report.worked_tasks.map(task => `• Отметка о работе над задачей ${JSON.stringify(task.title)} — ${task.url}`),
    ...report.own_items.map(item =>
      `• Своё дело ${JSON.stringify(item.title)} — ${item.status === 'completed' ? 'завершено' : 'в работе'}, срок ${item.due_date}. ${item.url}`),
    !report.worked_tasks.length && !report.own_items.length ? 'Доступных пунктов нет.' : '',
  ].filter(Boolean).join('\n')
}

function registerDailyReports(server: McpServer, kit: Kit): void {
  const { ctx } = kit
  const tool = 'get_daily_reports'
  defineTool(server, kit, tool, {
    title: 'Ежедневные отчёты', strictInput: true, annotations: READ_ONLY,
    description: 'Читает отправленные ежедневные отчёты пользователя или одного сотрудника из его ветки подчинения. '
      + 'Возвращает отмеченные задачи и собственные дела с названием, сроком и статусом там, где пользователь может открыть задачу. '
      + 'Даты from и to включительно по Москве. Без дат — последние 7 дней, включая сегодня. '
      + 'Период до 31 дня за вызов. Для большего периода запрашивайте соседние интервалы до 31 дня каждый. '
      + 'Одна страница содержит до 24 пунктов, длинный отчёт может продолжиться на следующей странице. '
      + 'Если есть next_cursor, передайте его без изменений с теми же фильтрами, пока страницы не закончатся.',
    input: {
      employee: employeeField.describe('По умолчанию текущий пользователь. ФИО, логин, идентификатор или «я».'),
      from: dateField.optional().describe('Начало периода, YYYY-MM-DD. Без from берутся 7 дней по дату to включительно.'),
      to: dateField.optional().describe('Конец периода, YYYY-MM-DD. По умолчанию сегодня по Москве.'),
      limit: z.number().int().min(1).max(15).default(7).describe('Максимум дат отчётов на странице.'),
      cursor: cursorField,
    },
    output: {
      employee: employeeOut, from: dateField, to: dateField,
      reports: z.array(reportOut), next_cursor: z.string().nullable(),
    },
  }, async ({ employee, from, to, limit, cursor }) => {
    const edge = cursor ? dailyCursor.safeParse(decodeCursor(cursor)).data : undefined
    if (cursor && (!edge || edge.viewer !== ctx.actor.id || (from && edge.from !== from) || (to && edge.to !== to)
      || edge.date < edge.from || edge.date > edge.to)) return badCursor(tool)
    const end = to ?? edge?.to ?? moscowParts(ctx.now()).date
    const firstDay = new Date(Date.parse(end) - 6 * DAY_MS).toISOString().slice(0, 10)
    const start = from ?? edge?.from ?? (firstDay < '0001-01-01' ? '0001-01-01' : firstDay)
    if (start > end || Date.parse(end) - Date.parse(start) >= MAX_REPORT_DAYS * DAY_MS) {
      return fail('Укажите период от 1 до 31 календарного дня. Дата from должна быть не позже to.',
        { code: 'validation', category: 'validation', field: 'from' })
    }

    const read = await ctx.db.transaction(async tx => {
      const actor = await currentActor(tx, ctx.actor)
      const org = await loadOrg(tx)
      const target = employee ?? edge?.employee ?? actor.id
      const pool = await loadUserDtos(tx, [...org.subtreeOf(actor.id)]
        .filter(id => canReadDailyReports(org, actor, id)).map(id => ({ id })))
      const match = selectEmployee(target, pool, actor.id)
      if ('error' in match) return match
      if (edge && edge.employee !== match.employee.id) return { error: badCursor(tool) }
      const days = await loadVisibleDailyReports(tx, org, actor, match.employee.id, {
        from: start, to: end, limit: limit + (edge?.item ? 2 : 1),
        before: edge ? { date: edge.date, inclusive: edge.item !== undefined } : undefined,
      })
      return { employee: match.employee, days }
    }, readSnapshot)
    if ('error' in read) return read.error
    const url = read.employee.id === ctx.actor.id ? `${ctx.publicUrl}/?s=chats&c=daily-reports` : profileUrl(ctx.publicUrl, read.employee.id)
    const page = reportPage(read.days, edge, limit, kit.taskUrl)
    const next = page.next && encodeCursor({ viewer: ctx.actor.id, employee: read.employee.id, from: start, to: end, ...page.next })
    return ok([
      `Ежедневные отчёты · ${fullName(read.employee)} · ${start} — ${end} (МСК). ${url}`,
      ...page.reports.map(reportText),
      !page.reports.length ? 'Отправленных отчётов за запрошенный период на этой странице нет.' : '',
      next ? `Следующая страница — next_cursor=${next}` : '',
    ].filter(Boolean).join('\n\n'), {
      employee: personRef(read.employee, url), from: start, to: end, reports: page.reports, next_cursor: next,
    })
  })
}

function registerEfficiency(server: McpServer, kit: Kit): void {
  const { ctx } = kit
  const tool = 'get_efficiency'
  defineTool(server, kit, tool, {
    title: 'Эффективность сотрудников', strictInput: true, annotations: READ_ONLY,
    description: 'Возвращает эффективность за последние 30 календарных дней по Москве, включая сегодня, по тем же правилам, что в приложении. '
      + 'Доступны свой показатель, показатели подчинённых и других сотрудников при наличии права на подробный «Пульс». '
      + 'Без employee возвращает всех доступных сотрудников постранично. percent=null означает, что принятых задач для расчёта нет. '
      + 'Открытые просрочки показаны отдельно. Если есть next_cursor, передайте его без изменений, пока страницы не закончатся.',
    input: {
      employee: employeeField,
      limit: z.number().int().min(1).max(50).default(20).describe('Максимум сотрудников на странице.'),
      cursor: cursorField,
    },
    output: { from: dateField, to: dateField, people: z.array(efficiencyOut), next_cursor: z.string().nullable() },
  }, async ({ employee, limit, cursor }) => {
    const now = ctx.now()
    const edge = cursor ? efficiencyCursor.safeParse(decodeCursor(cursor)).data : undefined
    if (cursor && (!edge || edge.viewer !== ctx.actor.id || employee !== undefined || edge.to !== moscowParts(now).date)) return badCursor(tool)
    const result = await ctx.db.transaction(async tx => {
      const actor = await currentActor(tx, ctx.actor)
      const { from, to, people } = await loadEfficiency(tx, actor, now)
      const metrics = new Map(people.map(person => [person.userId, person]))
      const ids = [...metrics.keys()].sort().filter(id => !edge || id > edge.after)
      const pool = await loadUserDtos(tx, (employee ? ids : ids.slice(0, limit)).map(id => ({ id })))
      const visible = new Map(pool.map(person => [person.id, person]))
      const match = employee ? selectEmployee(employee, pool, actor.id) : undefined
      if (match && 'error' in match) return match
      const page = match ? [match.employee.id] : ids.slice(0, limit)
      const rows = page.map(id => {
        const { percent, accepted, firstOnTime, reworkedOnTime, late, overdue } = metrics.get(id)!
        return {
          ...personRef(visible.get(id)!, profileUrl(ctx.publicUrl, id)), percent, accepted, late, overdue,
          first_on_time: firstOnTime, reworked_on_time: reworkedOnTime,
          low_sample: accepted > 0 && accepted < EFFICIENCY_MIN_SAMPLE,
        }
      })
      const last = page.at(-1)
      const next = !employee && last && ids.length > page.length ? encodeCursor({ viewer: actor.id, to, after: last }) : null
      return { from, to, people: rows, next_cursor: next }
    }, readSnapshot)
    if ('error' in result) return result.error
    const { from, to, people, next_cursor } = result
    const lines = people.map(person => {
      const rate = person.percent === null ? 'нет принятых задач для расчёта' : `${person.percent}%${person.low_sample ? ' (мало данных)' : ''}`
      return `${person.name} — ${rate}. Принято ${person.accepted}: в срок с первой сдачи ${person.first_on_time}, `
        + `в срок после доработки ${person.reworked_on_time}, с опозданием ${person.late}. Сейчас просрочено ${person.overdue}. ${person.url}`
    })
    return ok([
      `Эффективность · ${from} — ${to} (МСК) · доля принятых задач, сданных в срок с первого раза.`,
      ...lines,
      !lines.length ? 'Сотрудников на этой странице нет.' : '',
      next_cursor ? `Следующая страница — next_cursor=${next_cursor}` : '',
    ].filter(Boolean).join('\n'), { from, to, people, next_cursor })
  })
}

export function registerEmployeeReportTools(server: McpServer, kit: Kit): void {
  registerDailyReports(server, kit)
  registerEfficiency(server, kit)
}
