import {
  ADMIN_RIGHTS,
  TaskVisibilitySetting,
  WorkSchedule,
  isAdminRight,
  isOtherYear,
  moscowParts,
  parseRightsMap,
  type AdminRight,
  type AdminRightInfo,
  type JournalAction,
  type JournalEntryDto,
} from '@task-manager/shared/model'
import { plural } from '../dates'
import { formatSchedule } from '../people/schedule'
import { fillResultText, peopleText } from './places'
import { fullName, type Lookup } from '../workspace'

// The admin journal in words: one entry of the contract (admin.ts, JournalEntryDto) becomes what was done, over whom or
// what, and «было → стало» lines for the kind of entry. Plain functions with a test for every kind; the screen only draws them.
// Wording avoids the gender of the one acting («Права сотрудника изменены», not «изменил»). The journal is read by right 10 only
// and never holds a password, token or message text; the birthday arrives as 'set' or null and is never shown as a date.

/** What was done, by kind of entry (for an unknown kind: UNKNOWN_ACTION). */
export const JOURNAL_ACTION_LABELS: Record<JournalAction, string> = {
  user_invited: 'Сотрудник приглашён',
  user_updated: 'Карточка сотрудника изменена',
  user_blocked: 'Учётка отключена',
  user_unblocked: 'Учётка возвращена',
  user_sessions_revoked: 'Сброшены сессии на устройствах',
  invite_reissued: 'Вход сброшен, выдана новая ссылка-приглашение',
  invite_revoked: 'Приглашение отозвано',
  password_link_issued: 'Выдана ссылка для нового пароля',
  password_changed_by_link: 'Пароль изменён по ссылке',
  rights_changed: 'Права сотрудника изменены',
  admin_changed: 'Администратор назначен или снят',
  unit_rights_changed: 'Права отдела изменены',
  unit_created: 'Отдел создан',
  unit_renamed: 'Отдел переименован',
  unit_deleted: 'Отдел удалён',
  office_created: 'Офис создан',
  office_renamed: 'Офис переименован',
  office_deleted: 'Офис удалён',
  offices_filled: 'Пустые офисы заполнены по руководителям',
  group_deleted: 'Группа удалена',
  group_restored: 'Группа восстановлена',
  division_created: 'Подразделение создано',
  division_updated: 'Подразделение изменено',
  division_archived: 'Архив подразделения изменён',
  division_deleted: 'Подразделение удалено',
  office_structure_changed: 'Адрес и подразделения офиса изменены',
  unit_divisions_changed: 'Подразделения отдела изменены',
  unit_heads_changed: 'Глава отдела изменён',
  ownership_transferred: 'Роль собственника передана',
}

export const UNKNOWN_ACTION = 'Действие администратора'
export const UNKNOWN_ACTOR = 'Неизвестный сотрудник'

export interface JournalText {
  /** What was done. */
  what: string
  /** Over whom or what: a person, «Отдел «…»», «Офис «…»», «Группа «…»»; empty when the entry is about nobody. */
  target: string
  /** «было → стало» and plain facts, one line each. */
  lines: string[]
  /** A long list behind a fold (offices_filled: who got which office); empty for the others. */
  list: string[]
  /** What allowed it, the rights named rather than numbered: «право «Раздавать права»», «по структуре», «собственник». */
  basis: string
}

type Bag = Record<string, unknown>

const bag = (value: unknown): Bag => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Bag) : {})
const present = (value: unknown): boolean => value !== null && value !== undefined && value !== ''
const str = (value: unknown, empty: string): string => (typeof value === 'string' && value.trim() !== '' ? value : empty)
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

// A right by its name in quotes: numbers are not shown (decision 30.10), they stay in the PM's documents and in the code.
const rightName = (info: AdminRightInfo) => `«${info.label}»`
const infoOf = (right: AdminRight) => ADMIN_RIGHTS.find((info) => info.key === right)!

/**
 * The basis as the server wrote it, with each «право N» named: «по структуре, право 2» → «по структуре, право «Менять руководителя,
 * отдел и офис»». The journal is never rewritten, so the numbers stay in it; «по структуре», «собственник», «администратор» and a
 * number this screen does not know stay as written.
 */
export function basisText(basis: string): string {
  return basis.replace(/право (\d+)/g, (written, digits: string) => {
    const info = ADMIN_RIGHTS.find((right) => right.number === Number(digits))
    return info ? `право ${rightName(info)}` : written
  })
}

/** The rights of a list in the PM's order; anything that is not a known right is dropped (an unknown right is no right). */
function rightList(value: unknown): AdminRight[] {
  const named = new Set(Array.isArray(value) ? value.filter((item): item is AdminRight => typeof item === 'string' && isAdminRight(item)) : [])
  return ADMIN_RIGHTS.filter((info) => named.has(info.key)).map((info) => info.key)
}

const setting = (value: boolean | undefined) => (value === true ? 'да' : value === false ? 'нет' : 'как у отдела')

// ---------- when and over whom ----------

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']

/** «30 октября, 14:05» in Moscow time; the year is added for an entry of another year. */
export function journalWhen(iso: string, now: Date = new Date()): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  const [year, month, day] = moscowParts(at).date.split('-').map(Number)
  return `${day} ${MONTHS[month - 1]}${isOtherYear(at, now) ? ` ${year}` : ''}, ${moscowParts(at).time.slice(0, 5)}`
}

export const actorText = (entry: Pick<JournalEntryDto, 'actor'>): string => str(entry.actor?.name, UNKNOWN_ACTOR)

export function targetText(target: JournalEntryDto['target'] | undefined): string {
  const name = str(target?.name, '')
  switch (target?.kind) {
    case 'user':
      return name || 'Сотрудник'
    case 'unit':
      return name ? `Отдел «${name}»` : 'Отдел'
    case 'office':
      return name ? `Офис «${name}»` : 'Офис'
    case 'division':
      return name ? `Подразделение «${name}»` : 'Подразделение'
    case 'chat':
      return name ? `Группа «${name}»` : 'Группа без названия'
    default:
      return name
  }
}

// ---------- the lines of each kind ----------

/** The fields of a card change, in the order the card shows them: [key, label, shown when empty]. */
const CARD_FIELDS: readonly (readonly [string, string, string])[] = [
  ['firstName', 'Имя', '—'],
  ['lastName', 'Фамилия', '—'],
  ['jobTitle', 'Роль в компании', 'не указана'],
]
/** Manager, department and office: the journal keeps both the id and the name; the name is read, the id only says «changed». */
const PLACEMENT_FIELDS: readonly (readonly [string, string, string, string])[] = [
  ['managerId', 'managerName', 'Руководитель', 'нет'],
  ['unitId', 'unitName', 'Отдел', 'нет'],
  ['officeId', 'officeName', 'Офис', 'нет'],
]

const changeLine = (label: string, from: string, to: string) => `${label}: ${from} → ${to}`

function scheduleText(value: unknown): string {
  if (!present(value)) return 'не указан'
  const parsed = WorkSchedule.safeParse(value)
  return parsed.success ? formatSchedule(parsed.data) : 'изменён'
}

function cardLines(before: Bag, after: Bag): string[] {
  const lines: string[] = []
  const touched = (key: string) => key in before || key in after
  for (const [key, label, empty] of CARD_FIELDS) {
    if (touched(key)) lines.push(changeLine(label, str(before[key], empty), str(after[key], empty)))
  }
  for (const [idKey, nameKey, label, empty] of PLACEMENT_FIELDS) {
    if (touched(nameKey)) lines.push(changeLine(label, str(before[nameKey], empty), str(after[nameKey], empty)))
    else if (touched(idKey)) lines.push(`${label}: изменён`)
  }
  if (touched('birthDate')) {
    // Only whether there is one: the date is not the journal’s to show.
    const had = present(before.birthDate)
    const has = present(after.birthDate)
    lines.push(`День рождения ${had && !has ? 'убран' : !had && has ? 'указан' : 'изменён'}`)
  }
  if (touched('workSchedule')) lines.push(changeLine('График', scheduleText(before.workSchedule), scheduleText(after.workSchedule)))
  if (touched('positionId')) lines.push('Должность из списка изменена')
  return lines
}

const visibilityModeNames: Record<TaskVisibilitySetting['mode'], string> = {
  inherit: 'как у отдела', default: 'обычный доступ', selected: 'выборочно', all: 'вся компания',
}

function personalRightsLines(before: Bag, after: Bag): string[] {
  const oldRights = parseRightsMap(before.rights)
  const newRights = parseRightsMap(after.rights)
  const oldVisibility = TaskVisibilitySetting.safeParse(before.taskVisibility).data
  const newVisibility = TaskVisibilitySetting.safeParse(after.taskVisibility).data
  const visibilityChanged = oldVisibility !== undefined && newVisibility !== undefined
  const lines = ADMIN_RIGHTS.filter(info => oldRights[info.key] !== newRights[info.key] &&
    (info.key !== 'see_all_tasks' || !visibilityChanged))
    .map(info => changeLine(rightName(info), setting(oldRights[info.key]), setting(newRights[info.key])))
  if (visibilityChanged) {
    lines.push(oldVisibility.mode === 'selected' && newVisibility.mode === 'selected'
      ? 'Изменён выбор отделов и офисов для просмотра задач'
      : changeLine('Видимость задач', visibilityModeNames[oldVisibility.mode], visibilityModeNames[newVisibility.mode]))
  }
  return lines
}

function unitRightsLines(before: readonly AdminRight[], after: readonly AdminRight[]): string[] {
  const added = after.filter((right) => !before.includes(right))
  const removed = before.filter((right) => !after.includes(right))
  const names = (rights: AdminRight[]) => rights.map((right) => rightName(infoOf(right))).join(', ')
  const lines: string[] = []
  if (added.length > 0) lines.push(`Выданы: ${names(added)}`)
  if (removed.length > 0) lines.push(`Сняты: ${names(removed)}`)
  return lines
}

/** What deleting left behind: the active people without it, and the disabled ones whose link vanished (decision 10). */
function deletedLines(kind: 'unit' | 'office', after: Bag): string[] {
  const people = count(after.people)
  const disabled = count(after.disabledPeople)
  const lines: string[] = []
  if (people !== null) {
    const without = kind === 'unit' ? 'отдела' : 'офиса'
    lines.push(people > 0 ? `Без ${without} ${plural(people, ['остался', 'остались', 'остались'])} ${peopleText(people)}` : 'В нём никого не было')
  }
  if (disabled !== null && disabled > 0) lines.push(`Отключённых, у кого пропала привязка: ${disabled}`)
  const visibility = count(after.taskVisibilityScopesUpdated)
  if (visibility !== null && visibility > 0) lines.push(`Обновлена выборочная видимость (${peopleText(visibility)})`)
  return lines
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? (value === '' ? '—' : value) : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '—'

/** An unknown kind of entry: the plain facts it carries, so that nothing is lost, no more than a few lines. */
function plainLines(before: Bag, after: Bag): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => {
    const value = (key in after ? after : before)[key]
    return value === null || ['string', 'number', 'boolean'].includes(typeof value)
  })
  return keys.slice(0, 6).map((key) => changeLine(key, asText(before[key]), asText(after[key])))
}

// ---------- one entry ----------

export function describeEntry(entry: JournalEntryDto, lookup?: Lookup): JournalText {
  const before = bag(entry.before)
  const after = bag(entry.after)
  const target = targetText(entry.target)
  const basis = basisText(str(entry.basis, ''))
  const known = (JOURNAL_ACTION_LABELS as Record<string, string | undefined>)[entry.action]
  const result = (what: string, lines: string[] = [], list: string[] = []): JournalText => ({ what, target, lines, list, basis })
  const ids = (value: unknown, kind: 'division' | 'office' | 'user') => Array.isArray(value) ? value.map(id => {
    if (typeof id !== 'string') return 'неизвестно'
    if (kind === 'user') { const person = lookup?.users.get(id); return person ? fullName(person) : 'сотрудник недоступен' }
    return (kind === 'division' ? lookup?.divisions : lookup?.offices)?.get(id)?.name ?? (kind === 'division' ? 'удалённое подразделение' : 'удалённый офис')
  }).join(', ') || 'нет' : 'нет'
  const scope = (value: Bag) => value.divisionScope === 'all' ? 'Все подразделения, включая будущие' : value.divisionScope === 'selected' ? ids(value.divisionIds, 'division') : 'Не указано'
  const structure = (): string[] => [
    ...(before.divisionScope !== undefined || after.divisionScope !== undefined ? [changeLine('Подразделения', scope(before), scope(after))] : []),
    ...(before.officeIds !== undefined || after.officeIds !== undefined ? [changeLine('Офисы', ids(before.officeIds, 'office'), ids(after.officeIds, 'office'))] : []),
    ...(before.address !== undefined || after.address !== undefined ? [changeLine('Адрес', str(before.address, 'не указан'), str(after.address, 'не указан'))] : []),
    ...(before.divisionScope === undefined && (before.divisionIds !== undefined || after.divisionIds !== undefined) ? [changeLine('Подразделения', ids(before.divisionIds, 'division'), ids(after.divisionIds, 'division'))] : []),
  ]

  switch (entry.action) {
    case 'user_invited': {
      const lines = [
        ...(present(after.login) ? [`Логин: ${str(after.login, '—')}`] : []),
        ...(present(after.managerName) ? [`Руководитель: ${str(after.managerName, '—')}`] : []),
        ...(present(after.unitName) ? [`Отдел: ${str(after.unitName, '—')}`] : []),
        ...(present(after.officeName) ? [`Офис: ${str(after.officeName, '—')}`] : []),
        ...(after.isAdmin === true ? ['Администратор: да'] : []),
      ]
      return result(JOURNAL_ACTION_LABELS.user_invited, lines)
    }
    case 'user_updated':
      return result(JOURNAL_ACTION_LABELS.user_updated, [...cardLines(before, after), ...structure()])
    case 'division_created':
    case 'division_updated':
      return result(JOURNAL_ACTION_LABELS[entry.action], [...(before.name !== after.name ? [changeLine('Название', str(before.name, 'нет'), str(after.name, 'нет'))] : []), ...structure()])
    case 'division_deleted':
      return result(JOURNAL_ACTION_LABELS[entry.action])
    case 'division_archived':
      return result(after.archived === true ? 'Подразделение архивировано' : after.archived === false ? 'Подразделение возвращено из архива' : JOURNAL_ACTION_LABELS.division_archived)
    case 'office_structure_changed':
    case 'unit_divisions_changed':
      return result(JOURNAL_ACTION_LABELS[entry.action], structure())
    case 'unit_heads_changed':
      return result(JOURNAL_ACTION_LABELS[entry.action], [changeLine('Руководитель отдела', ids(before.headUserId ? [before.headUserId] : [], 'user'), ids(after.headUserId ? [after.headUserId] : [], 'user'))], Array.isArray(after.affectedUserIds) ? [ids(after.affectedUserIds, 'user')] : [])
    case 'ownership_transferred':
      return result(JOURNAL_ACTION_LABELS[entry.action], [changeLine('Собственник', str(before.ownerName, '—'), str(after.ownerName, '—'))])
    case 'user_blocked':
    case 'user_unblocked':
    case 'user_sessions_revoked':
    case 'invite_reissued':
    case 'invite_revoked':
    case 'password_link_issued':
    case 'password_changed_by_link':
    case 'group_deleted':
    case 'group_restored':
      return result(JOURNAL_ACTION_LABELS[entry.action])
    case 'rights_changed':
      return result(JOURNAL_ACTION_LABELS.rights_changed, personalRightsLines(before, after))
    case 'admin_changed': {
      if (after.isAdmin !== true) return result(after.isAdmin === false ? 'С сотрудника сняты права администратора' : JOURNAL_ACTION_LABELS.admin_changed)
      // Switching it on clears the person’s own settings: they are listed with what they were.
      const cleared = parseRightsMap(before.rights)
      const visibility = TaskVisibilitySetting.safeParse(before.taskVisibility).data
      const lines = ADMIN_RIGHTS.filter(info => cleared[info.key] !== undefined && (info.key !== 'see_all_tasks' || !visibility)).map(
        (info) => `Снята личная настройка: ${rightName(info)} (было: ${setting(cleared[info.key])})`,
      )
      if (visibility) lines.push(`Снята личная настройка «Видимость задач» (было ${visibilityModeNames[visibility.mode]})`)
      return result('Сотрудник сделан администратором', lines)
    }
    case 'unit_rights_changed':
      return result(JOURNAL_ACTION_LABELS.unit_rights_changed, unitRightsLines(rightList(before.rights), rightList(after.rights)))
    case 'unit_created':
    case 'office_created':
      return result(JOURNAL_ACTION_LABELS[entry.action], present(after.name) ? [`Название: «${str(after.name, '—')}»`] : [])
    case 'unit_renamed':
    case 'office_renamed':
      return result(JOURNAL_ACTION_LABELS[entry.action], [changeLine('Название', `«${str(before.name, '—')}»`, `«${str(after.name, '—')}»`)])
    case 'unit_deleted':
    case 'office_deleted':
      return result(JOURNAL_ACTION_LABELS[entry.action], deletedLines(entry.action === 'unit_deleted' ? 'unit' : 'office', after))
    case 'offices_filled': {
      const summary = fillResultText({ filled: count(after.filled) ?? 0, skippedNoManagerOffice: count(after.skippedNoManagerOffice) ?? 0, alreadySet: count(after.alreadySet) ?? 0 })
      const people = Array.isArray(after.people) ? after.people.map(bag) : []
      return result(JOURNAL_ACTION_LABELS.offices_filled, [summary], people.map((p) => `${str(p.name, 'Без имени')} — ${str(p.officeName, 'офис не указан')}`))
    }
    default:
      // A kind this screen does not know yet (a newer server): a general text and the plain facts, never a failure.
      return result(known ?? `${UNKNOWN_ACTION} (${str(entry.action, 'без названия')})`, plainLines(before, after))
  }
}
