import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ADMIN_RIGHTS, hasProductionCalendar, hasRight, isWorkday, moscowParts, rightsOf } from '@task-manager/shared/model'
import { z } from 'zod'
import { defineTool, fullName, ok, READ_ONLY, type Kit } from '../common'
import { DivisionSummaryOut, divisionSummary } from './divisions'

/** get_context: who «я» is, today's date and the working days. */

const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота']
const DAY_MS = 86_400_000
const NEXT_WORKDAYS = 5

/** Moscow date, time and weekday of an instant. */
export function moscowNow(now: Date) {
  const { date, time } = moscowParts(now)
  return { date, time: time.slice(0, 5), weekday: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]!, timezone: 'Europe/Moscow' as const }
}

/** The next `count` working days after `date` (not counting it), by the production calendar. */
export function workdaysAfter(date: string, count: number): string[] {
  const days: string[] = []
  let time = Date.parse(`${date}T00:00:00Z`)
  for (let guard = 0; days.length < count && guard < 400; guard += 1) {
    time += DAY_MS
    const iso = new Date(time).toISOString().slice(0, 10)
    if (isWorkday(iso)) days.push(iso)
  }
  return days
}

/** This year and the next: a year with a government decree (transfers included) or only the Labour Code holidays. */
export function calendarSources(date: string) {
  const year = Number(date.slice(0, 4))
  return [year, year + 1].map((value) => ({ year: value, source: hasProductionCalendar(value) ? ('decree' as const) : ('labor_code' as const) }))
}

/** Everything get_context says about the date: today in Moscow, whether it is a working day, the next working days, the calendars. */
export function datesContext(instant: Date) {
  const now = moscowNow(instant)
  return {
    now,
    today_is_workday: isWorkday(now.date),
    next_workdays: workdaysAfter(now.date, NEXT_WORKDAYS),
    calendar: calendarSources(now.date),
  }
}

const ContextOut = {
  divisions: z.array(DivisionSummaryOut.extend({ office_ids: z.array(z.string()) })).describe('Подразделения компании; архивные не назначают новым задачам.'),
  departments: z.array(z.object({ id: z.string(), name: z.string(), division_scope: z.enum(['all', 'selected']), division_ids: z.array(z.string()), head_id: z.string().nullable() })),
  offices: z.array(z.object({ id: z.string(), name: z.string(), address: z.string().nullable(), division_ids: z.array(z.string()) })),
  me: z.strictObject({
    id: z.string(),
    name: z.string(),
    login: z.string(),
    role: z.enum(['owner', 'member']).describe('owner — собственник, member — сотрудник'),
    is_admin: z.boolean(),
    job_title: z.string(),
    manager: z.string().nullable().describe('Имя руководителя; null у собственника'),
    division_scope: z.enum(['unspecified', 'selected', 'all']),
    division_ids: z.array(z.string()),
    headed_unit_ids: z.array(z.string()),
  }),
  sees_all_tasks: z.boolean().describe('true у собственника, администратора и тех, у кого есть право «Видеть все задачи»: они видят все задачи компании'),
  selected_task_scope: z.object({ unit_ids: z.array(z.uuid()), office_ids: z.array(z.uuid()) }).optional()
    .describe('Дополнительные отделы и офисы для чтения открытых задач при выборочной видимости'),
  rights: z
    .array(z.strictObject({ number: z.number(), key: z.string(), label: z.string() }))
    .describe('Права администратора, которые у пользователя есть сейчас (у собственника и администратора — все 11); пусто — обычный сотрудник'),
  can_assign_count: z.number().describe('Скольким сотрудникам (включая самого пользователя) можно ставить задачи'),
  now: z.strictObject({
    date: z.string().describe('Сегодня, YYYY-MM-DD'),
    time: z.string().describe('HH:MM'),
    weekday: z.string(),
    timezone: z.literal('Europe/Moscow'),
  }),
  today_is_workday: z.boolean(),
  next_workdays: z.array(z.string()).describe('Ближайшие 5 рабочих дней после сегодняшнего'),
  calendar: z
    .array(z.strictObject({ year: z.number(), source: z.enum(['decree', 'labor_code']) }))
    .describe('decree — выходные и переносы по постановлению правительства; labor_code — только праздники по ТК, без переносов'),
  app_url: z.string().describe('Адрес приложения'),
}

export function registerContextTool(server: McpServer, kit: Kit): void {
  const { ctx, load, nameOf } = kit

  defineTool(
    server,
    kit,
    'get_context',
    {
      title: 'Кто я и какое сегодня число',
      description:
        'Кто сейчас работает с трекером (имя, роль, должность, руководитель, права администратора), сегодняшняя дата, день недели и время по Москве, рабочий ли сегодня день и ближайшие рабочие дни. ' +
        'Вызывай, когда нужно узнать, кто такой «я», какое сегодня число, не выходной ли срок, или показать пользователю его права: какие задачи он видит, какие права администратора у него есть и кому он может ставить задачи. ' +
        'Перед каждым расчётом относительного срока («завтра», «в пятницу» и подобное) вызывай заново и используй свежий now.date по Москве. ' +
        'У пользователя ничего не спрашивай: ни имя, ни дату, ни часовой пояс.',
      input: { include_places: z.boolean().optional().describe('Включить в текст названия и ID отделов и офисов для настройки видимости') },
      output: ContextOut,
      annotations: READ_ONLY,
    },
    async ({ include_places }) => {
      const dir = await load()
      const { actor } = ctx
      const { now, today_is_workday: workday, next_workdays: nextWorkdays, calendar } = datesContext(ctx.now())
      const managerId = dir.me.managerId
      const manager = managerId ? nameOf(dir, managerId) : null
      const seesAll = hasRight(actor, 'see_all_tasks')
      const scope = actor.taskVisibilityScope
      const held = new Set(rightsOf(actor))
      const rights = ADMIN_RIGHTS.filter((right) => held.has(right.key)).map(({ number, key, label }) => ({ number, key, label }))
      const canAssignCount = dir.active.filter(dir.canAssignTo).length

      const role = dir.me.role === 'owner' ? 'собственник' : 'сотрудник'
      const lines = [
        `Вы — ${fullName(dir.me)} (id ${dir.me.id}, логин ${dir.me.login}): ${role}${dir.me.isAdmin ? ', администратор' : ''}; должность: ${dir.me.jobTitle || 'не указана'}; руководитель: ${manager ?? 'нет'}.`,
        `Сегодня ${now.date}, ${now.weekday}, ${now.time} по Москве; ${workday ? 'рабочий день' : 'выходной или праздник'}.`,
        `Ближайшие рабочие дни: ${nextWorkdays.join(', ')}.`,
        `Календарь: ${calendar.map((entry) => `${entry.year} — ${entry.source === 'decree' ? 'по постановлению правительства' : 'год без постановления: праздники по ТК, без переносов постановления'}`).join('; ')}.`,
        `${seesAll ? 'Видите все задачи компании' : 'Видите задачи своей ветки'}; ставить задачи можно ${canAssignCount} сотрудникам (включая себя).`,
        scope && 'Выборочный доступ также открывает для чтения задачи, в аудиторию которых включены выбранные отделы или офисы.',
        ...(include_places ? [
          'Отделы: ' + (dir.units ?? []).map(unit => `${unit.name} (id ${unit.id})`).join(', '),
          'Офисы: ' + (dir.offices ?? []).map(office => `${office.name} (id ${office.id})`).join(', '),
        ] : []),
        // The owner and administrators hold all eleven: naming them one by one would only be noise.
        rights.length === 0
          ? ''
          : rights.length === ADMIN_RIGHTS.length
            ? 'Права администратора: все.'
            : `Права администратора: ${rights.map((right) => right.label).join('; ')}.`,
        `Приложение: ${ctx.publicUrl}`,
      ].filter(Boolean)
      return ok(lines.join('\n'), {
        divisions: divisionSummary(dir.divisions).map(division => ({ ...division, office_ids: dir.divisions?.find(item => item.id === division.id)?.officeIds ?? [] })),
        departments: (dir.units ?? []).map(unit => ({ id: unit.id, name: unit.name, division_scope: unit.divisionScope, division_ids: unit.divisionIds, head_id: unit.headUserId })),
        offices: (dir.offices ?? []).map(office => ({ id: office.id, name: office.name, address: office.address, division_ids: office.divisionIds })),
        me: {
          id: dir.me.id,
          name: fullName(dir.me),
          login: dir.me.login,
          role: dir.me.role,
          is_admin: dir.me.isAdmin,
          job_title: dir.me.jobTitle,
          manager,
          division_scope: dir.me.divisionScope,
          division_ids: dir.me.divisionIds,
          headed_unit_ids: dir.me.headedUnitIds,
        },
        sees_all_tasks: seesAll,
        ...(scope && { selected_task_scope: { unit_ids: scope.unitIds, office_ids: scope.officeIds } }),
        rights,
        can_assign_count: canAssignCount,
        now,
        today_is_workday: workday,
        next_workdays: nextWorkdays,
        calendar,
        app_url: ctx.publicUrl,
      })
    },
  )
}
