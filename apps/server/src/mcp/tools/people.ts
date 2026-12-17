import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { belongsToDivision, normalizeSearch, WORK_FORMAT_LABELS, type EmployeeCardDto, type UserDto, type WorkSchedule } from '@task-manager/shared/model'
import { divisionIdOf } from './divisions'
import { z } from 'zod'
import { loadEmployeeCard } from '../../modules/people/service'
import { defineTool, fullName, ok, READ_ONLY, type Directory, type Kit } from '../common'
import { loadOffices, loadUnits } from './read-directory'
import { shortMoment } from './read-format'
import { adminRead, canReadDisabled, peopleSignInState } from './admin-access'
import { apiError } from '../../http/errors'
import { accountStatusText } from './admin-format'

/** People: get_person (the card of one employee) and list_people (who works here). */

const DAYS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']
const PlacementOut = {
  division_scope: z.enum(['unspecified', 'selected', 'all']),
  divisions: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  headed_units: z.array(z.strictObject({ id: z.string(), name: z.string() })),
}
function placementOf(dir: Directory, user: UserDto) {
  return { division_scope: user.divisionScope,
    divisions: (dir.divisions ?? []).filter(item => user.divisionScope === 'all' ? !item.archivedAt : user.divisionIds.includes(item.id)).map(({ id, name }) => ({ id, name })),
    headed_units: user.headedUnitIds.map(id => ({ id, name: dir.units?.find(item => item.id === id)?.name ?? 'Отдел' })),
  }
}

const PersonOut = z.strictObject({
  ...PlacementOut,
  id: z.string(),
  name: z.string(),
  login: z.string(),
  role: z.enum(['owner', 'member']).describe('owner — собственник, member — сотрудник'),
  is_admin: z.boolean(),
  disabled: z.boolean(),
  sign_in_set: z.boolean(),
  status: z.enum(['active', 'invited', 'disabled']),
  job_title: z.string(),
  unit: z.string().nullable().describe('Отдел'),
  office: z.string().nullable().describe('Офис; null — не указан'),
  manager: z.string().nullable().describe('Руководитель в видимой ветке; null, если связь скрыта или руководителя нет'),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  last_login_at: z.string().nullable().describe('Последний вход в приложение, ISO'),
  work_schedule: z
    .strictObject({
      days: z.array(z.string()).describe('Рабочие дни: пн, вт, …'),
      from: z.string(),
      to: z.string(),
      format: z.string().describe('офис, гибрид или удалёнка'),
    })
    .nullable()
    .describe('График работы; null — не заполнен'),
  birth_date: z.string().nullable().describe('День рождения YYYY-MM-DD; виден только тем, кому его показывает приложение (сам человек, руководители, администраторы)'),
  can_assign: z.boolean().describe('Можно ли пользователю ставить этому сотруднику задачи'),
})

const ListedPersonOut = z.strictObject({
  ...PlacementOut,
  id: z.string(),
  name: z.string(),
  login: z.string(),
  role: z.enum(['owner', 'member']),
  is_admin: z.boolean(),
  disabled: z.boolean(),
  sign_in_set: z.boolean(),
  status: z.enum(['active', 'invited', 'disabled']),
  last_login_at: z.string().nullable(),
  job_title: z.string(),
  manager: z.string().nullable(),
  unit: z.string().nullable(),
  office: z.string().nullable(),
  can_assign: z.boolean(),
})

const scheduleOf = (schedule: WorkSchedule | null) =>
  schedule
    ? { days: schedule.days.map((day) => DAYS[day - 1] ?? String(day)), from: schedule.from, to: schedule.to, format: WORK_FORMAT_LABELS[schedule.format] ?? schedule.format }
    : null

export function registerPeopleTools(server: McpServer, kit: Kit): void {
  const { ctx, load, resolve, nameOf } = kit

  /** Name of the effective manager (the tree repairs a missing one), null for the owner. */
  const managerName = (dir: Directory, user: UserDto) => {
    const managerId = user.managerId
    return managerId ? nameOf(dir, managerId) : null
  }

  defineTool(
    server,
    kit,
    'get_person',
    {
      title: 'Карточка сотрудника',
      description:
        'Карточка одного сотрудника: должность, отдел, офис, руководитель, почта, телефон, последний вход, график работы, день рождения (если приложение его вам показывает) ' +
        'и can_assign — можно ли пользователю ставить этому сотруднику задачи. Вызывай на «кто такой Иван», «как связаться с…», «в какие дни работает…», «можно ли поручить…». ' +
        '«Я» — сам пользователь. Имя можно назвать неполностью (фамилия или имя); если подходят несколько человек, инструмент вернёт варианты — спроси пользователя, кого он имеет в виду. Id не спрашивай.',
      strictInput: true,
      input: {
        person: z.string().trim().min(1).max(200).describe('Имя сотрудника (полное или только имя / фамилия), «я» — сам пользователь, либо id из списка вариантов'),
        include_disabled: z.boolean().optional().describe('Включить отключённых; нужно право блокировки или выдачи прав'),
      },
      output: { person: PersonOut },
      annotations: READ_ONLY,
    },
    async ({ person, include_disabled }) => {
      const dir = await load()
      const resolved = await adminRead<{ error: CallToolResult } | { target: UserDto; card: EmployeeCardDto }>(kit, undefined, async (tx, actor) => {
        if (include_disabled && !canReadDisabled(actor)) throw apiError(403, 'forbidden')
        const found = resolve(dir, person, include_disabled ? [...dir.byId.values()] : dir.active, 'не найден среди сотрудников', 'person')
        if ('error' in found) return { error: found.error }
        return { target: found.user, card: await loadEmployeeCard(tx, actor, found.user.id) }
      })
      if ('error' in resolved) return resolved.error
      // The birthday rule lives in the card (the person, those above, admins); nothing is widened here.
      const { card, target } = resolved
      const { user } = card
      const unit = user.unitId ? ((await loadUnits(ctx.db)).find((entry) => entry.id === user.unitId)?.name ?? null) : null
      const office = user.officeId ? ((await loadOffices(ctx.db)).find((entry) => entry.id === user.officeId)?.name ?? null) : null
      const manager = managerName(dir, user)
      const canAssign = dir.canAssignTo(target)
      const schedule = scheduleOf(user.workSchedule)
      const result = {
        ...placementOf(dir, user),
        id: user.id,
        name: fullName(user),
        login: user.login,
        role: user.role,
        is_admin: user.isAdmin,
        disabled: user.disabled,
        sign_in_set: card.signInSet,
        status: user.disabled ? 'disabled' as const : card.signInSet ? 'active' as const : 'invited' as const,
        job_title: user.jobTitle,
        unit,
        office,
        manager,
        email: user.email,
        phone: user.phone,
        last_login_at: user.lastLoginAt,
        work_schedule: schedule,
        birth_date: card.birthDate,
        can_assign: canAssign,
      }
      const lines = [
        `${result.name} (id ${result.id}) — ${user.jobTitle || 'должность не указана'}${unit ? `, отдел «${unit}»` : ''}${office ? `, офис «${office}»` : ''}${user.role === 'owner' ? ', собственник' : ''}${user.isAdmin && user.role !== 'owner' ? ', администратор' : ''}.`,
        accountStatusText(result.status, result.sign_in_set),
        manager ? `Руководитель: ${manager}.` : '',
        `Подразделения: ${user.divisionScope === 'all' ? 'все, включая будущие' : result.divisions.map(item => item.name).join(', ') || 'не указано'}. Руководит отделами: ${result.headed_units.map(item => item.name).join(', ') || 'нет'}.`,
        `Почта: ${user.email ?? 'не указана'}; телефон: ${user.phone ?? 'не указан'}.`,
        user.lastLoginAt ? `Последний вход: ${shortMoment(user.lastLoginAt)} по Москве.` : 'В приложение ещё не входил(а).',
        schedule ? `График: ${schedule.days.join(', ')}, ${schedule.from}–${schedule.to}, ${schedule.format}.` : 'График не заполнен.',
        card.birthDate ? `День рождения: ${card.birthDate}.` : '',
        canAssign ? 'Задачи этому сотруднику ставить можно.' : 'Ставить задачи этому сотруднику вам нельзя: задачи ставят себе и сотрудникам своего уровня и ниже.',
      ].filter(Boolean)
      return ok(lines.join('\n'), { person: result })
    },
  )

  defineTool(
    server,
    kit,
    'list_people',
    {
      title: 'Сотрудники',
      description:
        'Работающие сотрудники: id, имя, должность, руководитель, отдел, офис и can_assign — можно ли пользователю ставить им задачи. ' +
        'Вызывай, когда спрашивают «кто у нас…», «кто в отделе…», «кому я могу поставить задачу»: can_assign=true оставляет только тех, кому можно (включая самого пользователя). ' +
        'query — часть имени или фамилии. Список короткий (вся компания), постранично его читать не нужно. Для постановки задачи список не нужен: create_task сам находит человека по имени. Id у пользователя не спрашивай.',
      strictInput: true,
      input: {
        include_disabled: z.boolean().optional().describe('Включить отключённых; нужно право блокировки или выдачи прав'),
        employee_division: z.string().trim().min(1).optional().describe('Название подразделения сотрудников; фильтр не изменяет доступ.'),
        query: z.string().trim().min(1).max(200).optional().describe('Слова из имени или фамилии сотрудника'),
        can_assign: z.boolean().optional().describe('true — только те, кому пользователь может ставить задачи'),
      },
      output: { people: z.array(ListedPersonOut), total: z.number() },
      annotations: READ_ONLY,
    },
    async ({ query, can_assign, employee_division, include_disabled }) => {
      const dir = await load()
      const states = await adminRead(kit, undefined, async (tx, actor) => {
        if (include_disabled && !canReadDisabled(actor)) throw apiError(403, 'forbidden')
        return peopleSignInState(tx)
      })
      const divisionId = employee_division ? divisionIdOf(employee_division, dir) : null
      const unitNames = new Map((await loadUnits(ctx.db)).map((unit) => [unit.id, unit.name]))
      const officeNames = new Map((await loadOffices(ctx.db)).map((office) => [office.id, office.name]))
      const words = normalizeSearch(query ?? '').split(/\s+/).filter(Boolean)
      const people = (include_disabled ? [...dir.byId.values()] : dir.active)
        .filter((user) => {
          if (!belongsToDivision(user, divisionId)) return false
          if (can_assign === true && !dir.canAssignTo(user)) return false
          const haystack = normalizeSearch(`${user.firstName} ${user.lastName} ${user.login}`)
          return words.every((word) => haystack.includes(word))
        })
        .sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`, 'ru'))
        .map((user) => {
          const managerId = user.managerId
          return {
            ...placementOf(dir, user),
            id: user.id,
            name: fullName(user),
            login: user.login,
            role: user.role,
            is_admin: user.isAdmin,
            disabled: user.disabled,
            sign_in_set: states.get(user.id) ?? false,
            status: user.disabled ? 'disabled' as const : states.get(user.id) ? 'active' as const : 'invited' as const,
            last_login_at: user.lastLoginAt,
            job_title: user.jobTitle,
            manager: managerId ? nameOf(dir, managerId) : null,
            unit: user.unitId ? (unitNames.get(user.unitId) ?? null) : null,
            office: user.officeId ? (officeNames.get(user.officeId) ?? null) : null,
            can_assign: dir.canAssignTo(user),
          }
        })
      if (people.length === 0) return ok('Таких сотрудников нет.', { people: [], total: 0 })
      const lines = people.map(
        (person) => `• ${person.name} — ${person.job_title || 'должность не указана'}${person.unit ? `, ${person.unit}` : ''}${person.office ? `, офис ${person.office}` : ''}${person.manager ? `; руководитель ${person.manager}` : ''}${person.can_assign ? '' : '; задачи ему ставить нельзя'} (id ${person.id})` +
          `; логин ${person.login}; роль ${person.role === 'owner' ? 'собственник' : 'сотрудник'} (role=${person.role}); администратор ${person.is_admin ? 'да' : 'нет'} (is_admin=${person.is_admin}). ` +
          `${accountStatusText(person.status, person.sign_in_set)} Последний вход: ${person.last_login_at ? `${shortMoment(person.last_login_at)} по Москве (last_login_at=${person.last_login_at})` : 'не было (last_login_at=null)'}.`,
      )
      return ok(`Сотрудников: ${people.length}${can_assign === true ? ' (кому вы можете ставить задачи)' : ''}\n${lines.join('\n')}`, { people, total: people.length })
    },
  )
}
