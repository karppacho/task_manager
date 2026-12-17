import {
  LAST_DAYS,
  TASK_STATUS_LABELS,
  belongsToDivision,
  hasRight,
  isOverdue,
  matchesClosedPeriod,
  matchesQuery,
  moscowParts,
  normalizeSearch,
  type DirectoryItem,
  type DepartmentDto,
  type DivisionDto,
  type Org,
  type Task,
  type UserDto,
} from '@task-manager/shared/model'
import { plural, shiftIsoDate } from '../dates'

// Pure rules of «Отделы и офисы»: whom the screen is about, department/office/division cards, the team behind a card,
// the page of one employee and the search. The screens only draw what these return. The tasks they take are the ones the viewer
// sees (the caller filters them), so nothing here can show more than the viewer may know.

/** What the rules read of the company; the web's Lookup fits. */
export interface PlacesData {
  users: ReadonlyMap<string, UserDto>
  org: Org
  treeUserIds?: ReadonlySet<string>
  directionRootId?: string | null
  units: ReadonlyMap<string, DirectoryItem & Partial<Pick<DepartmentDto, 'divisionScope' | 'divisionIds'>>>
  offices: ReadonlyMap<string, DirectoryItem & { address?: string | null; divisionIds?: readonly string[] }>
  divisions?: ReadonlyMap<string, DivisionDto>
}

// ---------- whom the screen is about ----------

export interface PlacesScope {
  /** The whole company: the owner and holders of right 5 (administrators hold it). Anyone else sees their own branch. */
  whole: boolean
  /** The active people the screen is about: everyone, or those strictly below the viewer. */
  people: UserDto[]
}

/** The department of a person, or null when they have none or the directory does not list it. */
const unitIdOf = (user: UserDto, data: PlacesData): string | null => (user.unitId && data.units.has(user.unitId) ? user.unitId : null)

/** The office of a person, or null; an old offline copy of the workspace has no offices (the field may be missing). */
const officeIdOf = (user: UserDto, data: PlacesData): string | null => (user.officeId && data.offices.has(user.officeId) ? user.officeId : null)

export function placesScope(viewer: UserDto, data: PlacesData): PlacesScope {
  const treeUserIds = data.treeUserIds
  if (treeUserIds) {
    const people = [...data.users.values()].filter(user => !user.disabled && treeUserIds.has(user.id))
    return { whole: data.directionRootId === null, people }
  }
  const whole = hasRight(viewer, 'see_all_tasks')
  const people = [...data.users.values()].filter((user) => !user.disabled && (whole || data.org.isBelow(user.id, viewer.id)))
  return { whole, people }
}

/**
 * Whether the viewer gets the tab: the owner and holders of right 5 always (the whole company), anyone else when the people
 * below them in the branch sit in two or more different offices.
 */
export function canSeePlaces(viewer: UserDto, data: PlacesData): boolean {
  const { whole, people } = placesScope(viewer, data)
  if (whole) return true
  const offices = new Set<string>()
  for (const person of people) {
    const officeId = officeIdOf(person, data)
    if (officeId !== null) offices.add(officeId)
  }
  return offices.size >= 2
}

// ---------- open tasks ----------

/**
 * Open tasks (anything not done) per responsible and how many of them are late by the board's rule. As on the board a task the
 * responsible declined is still open and counts; subtasks count like any task. The caller passes the tasks the viewer sees.
 */
function openCounts(tasks: readonly Task[], now: Date): Map<string, { open: number; overdue: number }> {
  const counts = new Map<string, { open: number; overdue: number }>()
  for (const task of tasks) {
    if (task.status === 'done') continue
    const entry = counts.get(task.responsibleId) ?? { open: 0, overdue: 0 }
    entry.open += 1
    if (isOverdue(task, now)) entry.overdue += 1
    counts.set(task.responsibleId, entry)
  }
  return counts
}

// ---------- cards ----------

export const NO_UNIT_TITLE = 'Без отдела'
const NO_OFFICE_TITLE = 'без офиса'
/** The card of people without a department. */
const NO_UNIT_KEY = 'none'

export interface PlaceCard {
  /** Stable between renders: the team level finds its card by it. */
  key: string
  /** The linked division, the name of an all-division department, or the unassigned fallback. */
  title: string
  unitId: string | null
  officeId: string | null
  /** null/omitted: an all-division department or people without a matching explicit office link. */
  divisionId?: string | null
  /** Department/office names stay searchable after their repetition is removed from the title. */
  searchText?: string
  /** Explicit address; otherwise the office name or «Без офиса» to distinguish locations. */
  address?: string | null
  /** Active people of the card inside the viewer's scope. */
  members: UserDto[]
  /** Open tasks whose responsible is one of the members. */
  tasks: number
  /** Of those, late by the board's rule. */
  overdue: number
}

/**
 * The cards: by department, inside it by office. A department keeps one card while none of its people (the viewer's scope) has an
 * office; once some have, each office is a card and those without an office are «Отдел · без офиса». People without a department
 * share one card, whatever their offices. Departments go in the order of the directory, offices by name and «без офиса» last,
 * «Без отдела» at the end.
 */
export function buildPlaceCards(people: readonly UserDto[], data: PlacesData, tasks: readonly Task[], now: Date): PlaceCard[] {
  const splitUnits = new Set<string>()
  for (const person of people) {
    const unitId = unitIdOf(person, data)
    if (unitId !== null && officeIdOf(person, data) !== null) splitUnits.add(unitId)
  }

  const counts = openCounts(tasks, now)
  const cards = new Map<string, PlaceCard>()
  for (const person of people) {
    const unitId = unitIdOf(person, data)
    const officeId = unitId !== null && splitUnits.has(unitId) ? officeIdOf(person, data) : null
    for (const divisionId of cardDivisions(person, unitId, officeId, data)) {
      const key = unitId === null ? NO_UNIT_KEY : `${unitId}|${officeId ?? ''}${divisionId ? `|${divisionId}` : ''}`
      let card = cards.get(key)
      if (!card) {
        const office = officeId ? data.offices.get(officeId) : undefined
        const address = office?.address?.trim() || office?.name || (unitId !== null && splitUnits.has(unitId) ? NO_OFFICE_TITLE : null)
        const title = cardTitle(unitId, divisionId, data)
        const searchText = `${title} ${unitId ? data.units.get(unitId)!.name : ''} ${office?.name ?? ''}`
        card = { key, title, searchText, unitId, officeId, divisionId, ...(address ? { address } : {}), members: [], tasks: 0, overdue: 0 }
        cards.set(key, card)
      }
      card.members.push(person)
      // Keep the established member workload: all visible tasks, including company/unspecified tasks.
      // A person assigned to multiple divisions has that same workload in each of their cards.
      const own = counts.get(person.id)
      if (own) {
        card.tasks += own.open
        card.overdue += own.overdue
      }
    }
  }

  const unitOrder = new Map([...data.units.keys()].map((id, index) => [id, index]))
  const rank = (card: PlaceCard) => (card.unitId === null ? Number.POSITIVE_INFINITY : (unitOrder.get(card.unitId) ?? Number.POSITIVE_INFINITY))
  const officeName = (card: PlaceCard) => (card.officeId === null ? '' : (data.offices.get(card.officeId)?.name ?? ''))
  return [...cards.values()].sort(
    (a, b) =>
      (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1) ||
      Number(a.officeId === null) - Number(b.officeId === null) ||
      officeName(a).localeCompare(officeName(b), 'ru') ||
      Number(a.divisionId === null) - Number(b.divisionId === null) || a.title.localeCompare(b.title, 'ru'),
  )
}

function cardDivisions(person: UserDto, unitId: string | null, officeId: string | null, data: PlacesData): (string | null)[] {
  const unit = unitId ? data.units.get(unitId) : undefined
  if (!unit || unit.divisionScope !== 'selected') return [null]
  // Office links describe the place; employee memberships decide which visible people belong in each card.
  // Never invent an office/division link from a person's memberships, or create empty offices outside their scope.
  const linked = officeId ? data.offices.get(officeId)?.divisionIds ?? [] : []
  const divisions = [...new Set(linked)].filter(id => data.divisions?.has(id) && unit.divisionIds?.includes(id) && belongsToDivision(person, id))
  return divisions.length ? divisions : [null]
}

function cardTitle(unitId: string | null, divisionId: string | null, data: PlacesData): string {
  if (unitId === null) return NO_UNIT_TITLE
  const unit = data.units.get(unitId)!
  if (unit.divisionScope !== 'selected') return unit.name
  return divisionId ? data.divisions!.get(divisionId)!.name : 'Не указано'
}

/** «12 сотрудников» and «30 задач» for a card, the head of a team and a row. */
export const peopleText = (count: number): string => `${count} ${plural(count, ['сотрудник', 'сотрудника', 'сотрудников'])}`
export const tasksText = (count: number): string => `${count} ${plural(count, ['задача', 'задачи', 'задач'])}`
/** «12 активных задач» under the name of a team. */
export const activeTasksText = (count: number): string => `${count} ${plural(count, ['активная задача', 'активные задачи', 'активных задач'])}`

/** «просрочена», «просрочены», «просрочено»: the plaque and the label under the number agree with the count. */
export const overdueWord = (count: number): string => plural(count, ['просрочена', 'просрочены', 'просрочено'])
export const overdueText = (count: number): string => `${count} ${overdueWord(count)}`

export interface PlaceSection {
  /** The department's id, or `none` for the people without one. */
  key: string
  /** The department as the directory names it, or «Без отдела». */
  title: string
  cards: PlaceCard[]
}

/**
 * The cards under their departments, for the screen without a search: in the order of the directory, «Без отдела» last. A
 * department no card belongs to has no section; the cards keep the order buildPlaceCards gave them (a department with two
 * offices has both in one section, «Отдел · без офиса» in its own department).
 */
export function groupByUnit(cards: readonly PlaceCard[], data: Pick<PlacesData, 'units'>): PlaceSection[] {
  const sections: PlaceSection[] = []
  for (const unit of data.units.values()) {
    const own = cards.filter((card) => card.unitId === unit.id)
    if (own.length > 0) sections.push({ key: unit.id, title: unit.name, cards: own })
  }
  const loose = cards.filter((card) => card.unitId === null || !data.units.has(card.unitId))
  if (loose.length > 0) sections.push({ key: NO_UNIT_KEY, title: NO_UNIT_TITLE, cards: loose })
  return sections
}

/** «Поддержка · Офис 1» for the page of an employee: the department and the office, whichever is set. */
export function placeLabel(user: UserDto, data: PlacesData): string {
  const unitId = unitIdOf(user, data)
  const officeId = officeIdOf(user, data)
  const parts = [unitId !== null ? data.units.get(unitId)!.name : null, officeId !== null ? data.offices.get(officeId)!.name : null]
  return parts.filter((part): part is string => part !== null).join(' · ') || NO_UNIT_TITLE
}

// ---------- team ----------

export interface TeamMember {
  user: UserDto
  /** Open tasks of this responsible. */
  tasks: number
  /** Of those, late by the board's rule. */
  overdue: number
}

/** By surname, then by first name; the owner has no surname and comes first. */
const bySurname = (a: Pick<UserDto, 'firstName' | 'lastName'>, b: Pick<UserDto, 'firstName' | 'lastName'>): number =>
  a.lastName.localeCompare(b.lastName, 'ru') || a.firstName.localeCompare(b.firstName, 'ru')

/** The team of a card: with late tasks first, then by surname. */
export function buildTeam(members: readonly UserDto[], tasks: readonly Task[], now: Date): TeamMember[] {
  const counts = openCounts(tasks, now)
  return members
    .map((user) => ({ user, tasks: counts.get(user.id)?.open ?? 0, overdue: counts.get(user.id)?.overdue ?? 0 }))
    .sort((a, b) => Number(b.overdue > 0) - Number(a.overdue > 0) || bySurname(a.user, b.user))
}

// ---------- the page of an employee ----------

/** «Все», «От <я>», «Создал сам», «Завершённые». */
export type EmployeeFilter = 'all' | 'fromViewer' | 'self' | 'done'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** The board's deadline as an instant: the given minute, or the end of the due day when there is no time (Moscow, UTC+3). */
function deadlineOf(task: Pick<Task, 'dueDate' | 'dueTime'>): number {
  return task.dueTime
    ? Date.parse(`${task.dueDate}T${task.dueTime}:00+03:00`)
    : Date.parse(`${shiftIsoDate(task.dueDate, 1)}T00:00:00+03:00`)
}

/**
 * The tasks on the page of an employee, each list in its order. Only tasks the person is the responsible of: being a coexecutor
 * does not count. «Все» are the open ones, the earliest deadline (the most overdue) first; «От <я>» and «Создал сам» narrow them
 * by author; «Завершённые» are the ones closed within the last 30 days (as the pulse counts them), the latest first.
 */
export function employeeTaskLists(tasks: readonly Task[], personId: string, viewerId: string, now: Date): Record<EmployeeFilter, Task[]> {
  const mine = tasks.filter((task) => task.responsibleId === personId)
  const open = mine.filter((task) => task.status !== 'done').sort((a, b) => deadlineOf(a) - deadlineOf(b) || a.createdAt.localeCompare(b.createdAt))
  const today = moscowParts(now).date
  const from = shiftIsoDate(today, -(LAST_DAYS - 1))
  const done = mine
    .filter((task) => task.status === 'done' && matchesClosedPeriod(task, from, today))
    .sort((a, b) => Date.parse(b.completedAt ?? '') - Date.parse(a.completedAt ?? ''))
  return {
    all: open,
    fromViewer: open.filter((task) => task.authorId === viewerId),
    self: open.filter((task) => task.authorId === personId),
    done,
  }
}

/**
 * The lists of an employee's page under the search of the header (decision 02.11): every word in the title or the description,
 * as the board's search without the chat. An empty query keeps the lists as they are.
 */
export function searchEmployeeLists(lists: Record<EmployeeFilter, Task[]>, query: string): Record<EmployeeFilter, Task[]> {
  if (!query.trim()) return lists
  const keep = (list: Task[]) => list.filter((task) => matchesQuery(task, query))
  return { all: keep(lists.all), fromViewer: keep(lists.fromViewer), self: keep(lists.self), done: keep(lists.done) }
}

export interface DueLeft {
  overdue: boolean
  /** «Осталось 3 ч», «Осталось 5 дн.» or «Просрочка 21 ч». */
  label: string
  /** 0..1: how much of the time from setting the task to its deadline has passed; a late task is full. */
  ratio: number
}

/**
 * Time to the deadline in hours while it is under two days, in days after that; rounded up, so a task is never promised more time
 * than it has and a late one is never «0 ч». Late means the board's rule (isOverdue); the span counts from the deadline.
 */
export function dueLeft(task: Pick<Task, 'status' | 'dueDate' | 'dueTime' | 'createdAt'>, now: Date): DueLeft {
  const deadline = deadlineOf(task)
  const overdue = isOverdue(task, now)
  const span = Math.abs(deadline - now.getTime())
  const amount = span < 2 * DAY_MS ? `${Math.max(1, Math.ceil(span / HOUR_MS))} ч` : `${Math.ceil(span / DAY_MS)} дн.`
  const total = deadline - Date.parse(task.createdAt)
  const passed = now.getTime() - Date.parse(task.createdAt)
  const ratio = overdue || total <= 0 ? 1 : Math.min(1, Math.max(0, passed / total))
  return { overdue, label: `${overdue ? 'Просрочка' : 'Осталось'} ${amount}`, ratio }
}

/** What the «Осталось» plaque and its bar are painted by: red when late, yellow while the deadline is today, grey otherwise. */
export type RemainingTone = 'late' | 'today' | 'calm'

/** A closed task has nothing left, so it is calm; the rest by the board's rule and the Moscow day. */
export function remainingTone(task: Pick<Task, 'status' | 'dueDate' | 'dueTime'>, now: Date): RemainingTone {
  if (task.status === 'done') return 'calm'
  if (isOverdue(task, now)) return 'late'
  return task.dueDate === moscowParts(now).date ? 'today' : 'calm'
}

export interface StatusPlaque {
  label: string
  /** `late` is red; the others are the tones the board gives the statuses (STATUS_TONE of TaskParts). */
  tone: 'late' | 'slate' | 'blue' | 'green' | 'sand'
}

/**
 * The status in a row of tasks: a red «Просрочена» for an open task that is late (the board's rule), otherwise the status as the
 * board names it, in its tone; a closed task that was cancelled says so.
 */
export function statusPlaque(task: Pick<Task, 'status' | 'cancelled' | 'dueDate' | 'dueTime'>, now: Date): StatusPlaque {
  if (task.status === 'done') return task.cancelled ? { label: 'Отменена', tone: 'sand' } : { label: TASK_STATUS_LABELS.done, tone: 'green' }
  if (isOverdue(task, now)) return { label: 'Просрочена', tone: 'late' }
  return { label: TASK_STATUS_LABELS[task.status], tone: task.status === 'new' ? 'slate' : 'blue' }
}

/** «Сам» for what the employee set themselves, «От меня» for what the viewer set, otherwise the name; on one's own page «Сам» wins. */
export function authorLabel(authorId: string, personId: string, viewerId: string, name: string): string {
  if (authorId === personId) return 'Сам'
  return authorId === viewerId ? 'От меня' : name
}

/** The Moscow day a closed task was closed on, YYYY-MM-DD. */
export const closedDay = (task: Pick<Task, 'completedAt'>): string | null => (task.completedAt ? moscowParts(new Date(task.completedAt)).date : null)

/** The share of tasks done on time as a whole percent; null when nothing was done (the screen shows «—»). */
export function onTimeShare(last30: { done: number; doneOnTime: number }): number | null {
  return last30.done === 0 ? null : Math.round((100 * last30.doneOnTime) / last30.done)
}

// ---------- search ----------

/** Every word of the query occurs in the text; case and ё/е do not matter. An empty query matches everything. */
function matchesWords(text: string, query: string): boolean {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = normalizeSearch(text)
  return words.every((word) => haystack.includes(word))
}

/** Division, department, office name and address stay searchable, even when absent from the visible title. */
export function searchCards(cards: readonly PlaceCard[], query: string): PlaceCard[] {
  return cards.filter((card) => matchesWords(`${card.searchText ?? card.title} ${card.address ?? ''}`, query))
}

/** People by name and role; the order is kept. */
export function findPeople(people: readonly UserDto[], query: string): UserDto[] {
  return people.filter((person) => matchesWords(`${person.firstName} ${person.lastName} ${person.jobTitle}`, query))
}
