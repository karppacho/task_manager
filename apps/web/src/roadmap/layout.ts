import { isOverdue, moscowParts, type DirectoryItem, type Task, type UserDto } from '@task-manager/shared/model'
import { formatMonth, formatRange } from '../components/ratingFormat'
import { fullName } from '../workspace'

// «Роадмап»: where tasks stand on a day axis. Pure functions, no DOM and no React: the page draws what they return.

export const SCALES = ['weeks', 'months'] as const
export type RoadmapScale = (typeof SCALES)[number]
export const SCALE_LABELS: Record<RoadmapScale, string> = { weeks: 'Недели', months: 'Месяцы' }

export const GROUPINGS = ['responsible', 'unit'] as const
export type RoadmapGrouping = (typeof GROUPINGS)[number]
export const GROUPING_LABELS: Record<RoadmapGrouping, string> = { responsible: 'По ответственному', unit: 'По отделу' }

/** Width of one day on the timeline, px. */
export const DAY_WIDTH: Record<RoadmapScale, number> = { weeks: 36, months: 10 }

export const NO_UNIT_TITLE = 'Без отдела'
const UNKNOWN_PERSON = 'Неизвестный пользователь'

// Days. Calendar dates are YYYY-MM-DD strings; the arithmetic runs on whole days since 1970-01-01 in UTC, so the machine's
// timezone never leaks in. Dates are only turned back into strings inside the capped range (see buildRange).

const DAY_MS = 86_400_000

/** Whole days from 1970-01-01 to a YYYY-MM-DD date. */
export function dayNumber(iso: string): number {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS)
}

/** The YYYY-MM-DD date of a day number. */
export function isoOfDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10)
}

export function addDays(iso: string, days: number): string {
  return isoOfDay(dayNumber(iso) + days)
}

/** Days from the first date to the second (negative when the second is earlier). */
export function daysBetween(fromIso: string, toIso: string): number {
  return dayNumber(toIso) - dayNumber(fromIso)
}

/** 0 for Monday … 6 for Sunday (1970-01-01, day 0, was a Thursday). */
function weekdayOfDay(day: number): number {
  return (((day + 3) % 7) + 7) % 7
}

export const weekday = (iso: string): number => weekdayOfDay(dayNumber(iso))

const monthStartOfDay = (day: number): number => {
  const date = new Date(day * DAY_MS)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / DAY_MS
}

const monthEndOfDay = (day: number): number => {
  const date = new Date(day * DAY_MS)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / DAY_MS - 1
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

// Spans and the visible range.

/** The days a bar covers, both included. */
export interface TaskSpan {
  /** The day the task was set (Moscow). */
  startDay: string
  /** The due day; when that is before the day it was set, the bar is that one day. */
  endDay: string
}

export function taskSpan(task: Pick<Task, 'createdAt' | 'dueDate'>): TaskSpan {
  const created = Date.parse(task.createdAt)
  // A damaged timestamp must not break the whole page: the task is drawn on its due day.
  const startDay = Number.isNaN(created) ? task.dueDate : moscowParts(new Date(created)).date
  return { startDay, endDay: task.dueDate < startDay ? startDay : task.dueDate }
}

/** The timeline: whole days from `from` to `to`, both included. */
export interface TimeRange {
  from: string
  to: string
  days: number
}

/** Free days before the earliest start and after the latest due day: room to look around and to drag a due date further. */
const PADDING: Record<RoadmapScale, { lead: number; tail: number }> = {
  weeks: { lead: 7, tail: 21 },
  months: { lead: 14, tail: 45 },
}
/** A timeline is never shorter than this, so it is wider than a screen even with one task. */
const MIN_DAYS: Record<RoadmapScale, number> = { weeks: 56, months: 150 }
/** A mistyped year (the date field accepts any) must not build a timeline of centuries. */
export const MAX_DAYS_BEFORE_TODAY = 366
export const MAX_DAYS_AFTER_TODAY = 731

/**
 * From the earliest day a bar starts to the latest it ends, with free days around and always with today inside. Whole weeks
 * (Monday to Sunday) on the weeks scale, whole months on the months scale. Days beyond the cap are cut off: bars reaching
 * past it are drawn up to its edge (see placeBar).
 */
export function buildRange(spans: readonly TaskSpan[], today: string, scale: RoadmapScale): TimeRange {
  const todayDay = dayNumber(today)
  let first = todayDay
  let last = todayDay
  for (const span of spans) {
    first = Math.min(first, dayNumber(span.startDay))
    last = Math.max(last, dayNumber(span.endDay))
  }
  const { lead, tail } = PADDING[scale]
  first = Math.max(first - lead, todayDay - MAX_DAYS_BEFORE_TODAY)
  last = Math.min(last + tail, todayDay + MAX_DAYS_AFTER_TODAY)

  let from: number
  let to: number
  if (scale === 'weeks') {
    from = first - weekdayOfDay(first)
    to = last + (6 - weekdayOfDay(last))
    while (to - from + 1 < MIN_DAYS.weeks) to += 7
  } else {
    from = monthStartOfDay(first)
    to = monthEndOfDay(last)
    while (to - from + 1 < MIN_DAYS.months) to = monthEndOfDay(to + 1)
  }
  return { from: isoOfDay(from), to: isoOfDay(to), days: to - from + 1 }
}

/** Where a bar stands on the timeline: day indexes from its start, both included, cut to the timeline. */
export interface BarPlacement {
  start: number
  end: number
  /** The task began before the timeline does. */
  clippedStart: boolean
  /** The due day is not on the timeline (past its end, or before its start): the bar's real end cannot be shown, so it cannot be dragged. */
  clippedEnd: boolean
}

export function placeBar(span: TaskSpan, range: TimeRange): BarPlacement {
  const last = range.days - 1
  const start = daysBetween(range.from, span.startDay)
  const end = daysBetween(range.from, span.endDay)
  return { start: clamp(start, 0, last), end: clamp(end, 0, last), clippedStart: start < 0, clippedEnd: end > last || end < 0 }
}

/** The bar as it would stand with another due day (while it is dragged or saved); never shorter than the day it was set. */
export function placeBarWithDue(span: TaskSpan, dueDay: string, range: TimeRange): BarPlacement {
  return placeBar({ startDay: span.startDay, endDay: dueDay < span.startDay ? span.startDay : dueDay }, range)
}

/** Where "now" is on the timeline, in days from its start (a fraction of the Moscow day). */
export function nowOffset(range: TimeRange, now: Date): number {
  const { date, time } = moscowParts(now)
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
  return daysBetween(range.from, date) + minutes / 1440
}

// The axis.

export interface AxisCell {
  /** Day index of its first day. */
  start: number
  days: number
  label: string
  /** A Saturday or a Sunday (one-day cells of the weeks scale). */
  weekend?: boolean
}

export interface Axis {
  /** Weeks on the weeks scale, months on the months scale. */
  upper: AxisCell[]
  /** Days on the weeks scale, weeks (labelled with their Monday) on the months scale. */
  lower: AxisCell[]
  /** Saturday-and-Sunday stretches to shade (weeks scale only). */
  weekends: { start: number; days: number }[]
  /** Vertical lines between periods; the strong ones are the main division (weeks, then months). */
  rules: { at: number; strong: boolean }[]
}

/** The calendar weeks that touch the range: the day index they start at, their length inside it and their Monday. */
function weekCells(range: TimeRange): { start: number; days: number; monday: string }[] {
  const from = dayNumber(range.from)
  const cells: { start: number; days: number; monday: string }[] = []
  for (let at = 0; at < range.days; ) {
    const weekday = weekdayOfDay(from + at)
    const days = Math.min(7 - weekday, range.days - at)
    cells.push({ start: at, days, monday: isoOfDay(from + at - weekday) })
    at += days
  }
  return cells
}

export function buildAxis(range: TimeRange, scale: RoadmapScale): Axis {
  const from = dayNumber(range.from)
  const weeks = weekCells(range)
  const rules: Axis['rules'] = []
  const weekends: Axis['weekends'] = []
  const upper: AxisCell[] = []
  const lower: AxisCell[] = []

  if (scale === 'weeks') {
    for (const week of weeks) {
      upper.push({ start: week.start, days: week.days, label: formatRange(week.monday, addDays(week.monday, 6)) })
      if (week.start > 0) rules.push({ at: week.start, strong: true })
    }
    for (let at = 0; at < range.days; at++) {
      const date = new Date((from + at) * DAY_MS)
      const weekend = weekdayOfDay(from + at) >= 5
      lower.push({ start: at, days: 1, label: String(date.getUTCDate()), weekend })
      const open = weekends[weekends.length - 1]
      if (!weekend) continue
      if (open && open.start + open.days === at) open.days += 1
      else weekends.push({ start: at, days: 1 })
    }
  } else {
    for (let at = 0; at < range.days; ) {
      const day = from + at
      const days = Math.min(monthEndOfDay(day) - day + 1, range.days - at)
      upper.push({ start: at, days, label: formatMonth(isoOfDay(day)) })
      if (at > 0) rules.push({ at, strong: true })
      at += days
    }
    for (const week of weeks) {
      // The first week may begin before the range does: it has no Monday of its own to name.
      const monday = week.start > 0 || weekdayOfDay(from) === 0
      lower.push({ start: week.start, days: week.days, label: monday ? String(Number(week.monday.slice(8, 10))) : '' })
      if (week.start > 0 && !rules.some((rule) => rule.at === week.start)) rules.push({ at: week.start, strong: false })
    }
    rules.sort((a, b) => a.at - b.at)
  }
  return { upper, lower, weekends, rules }
}

// Rows and groups.

export type BarTone = 'new' | 'in_progress' | 'done' | 'cancelled'

export interface RoadmapRow {
  task: Task
  /** Drawn under its parent task. */
  subtask: boolean
  responsible: { id: string; name: string }
  /** The unit of the responsible. */
  unit: { id: string; name: string } | null
  span: TaskSpan
  bar: BarPlacement
  /** The board's rule (isOverdue). */
  overdue: boolean
  /** An open task marked «Горит». */
  hot: boolean
  tone: BarTone
}

export interface RoadmapGroup {
  /** Unique among the groups of one roadmap. */
  key: string
  title: string
  /** The unit of the person, when grouped by responsible. */
  subtitle: string | null
  rows: RoadmapRow[]
  hot: number
  overdue: number
}

export interface RoadmapInput {
  /** The tasks the viewer sees, subtasks among them. */
  tasks: readonly Task[]
  users: ReadonlyMap<string, UserDto>
  /** In the order the company lists its units. */
  units: ReadonlyMap<string, DirectoryItem>
  now: Date
  /** Moscow date, YYYY-MM-DD. */
  today: string
  scale: RoadmapScale
  grouping: RoadmapGrouping
  /** Completed and cancelled tasks too. */
  showDone: boolean
  /** Explicit UI viewport, independently of scale. 'all' requires a complete authorized source. */
  window?: { from: string; to: string } | 'all'
}

export interface Roadmap {
  range: TimeRange
  axis: Axis
  /** Day index of today, always inside the range. */
  todayIndex: number
  /** Day index of the present moment (a fraction), for the «now» line. */
  nowAt: number
  groups: RoadmapGroup[]
  rowCount: number
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The roadmap of the given tasks. Each task is a bar from the day it was set to its due day. A group holds the tasks of one
 * responsible (their unit named next to them) or of one unit — the unit of the responsible, «Без отдела» last. A subtask
 * stands right under its task, in its task's group, whoever it belongs to; one whose task is not drawn (not visible, or
 * completed and hidden) is a row of its own, in the group of its own responsible. Completed and cancelled tasks are left out
 * unless asked for.
 */
export function buildRoadmap(input: RoadmapInput): Roadmap {
  const { users, units, now, today, scale, grouping } = input
  const tasks = input.tasks.filter((task) => {
    if (!input.showDone && task.status === 'done') return false
    if (!input.window || input.window === 'all') return true
    const span = taskSpan(task)
    return span.startDay <= input.window.to && span.endDay >= input.window.from
  })
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const spans = new Map(tasks.map((task) => [task.id, taskSpan(task)]))
  let range = buildRange([...spans.values()], today, scale)
  if (input.window) {
    const from = input.window === 'all' ? [...spans.values()].reduce((day, span) => span.startDay < day ? span.startDay : day, today) : input.window.from
    const to = input.window === 'all' ? [...spans.values()].reduce((day, span) => span.endDay > day ? span.endDay : day, today) : input.window.to
    const days = daysBetween(from, to) + 1
    if (!Number.isFinite(days) || days < 1 || days > 73_049) throw new RangeError('Invalid roadmap window')
    range = { from, to, days }
  }

  // Subtasks are one level deep: only a task without a parent of its own takes children.
  const children = new Map<string, Task[]>()
  const tops: Task[] = []
  for (const task of tasks) {
    const parent = task.parentId === null ? undefined : byId.get(task.parentId)
    if (parent && parent.parentId === null) children.set(parent.id, [...(children.get(parent.id) ?? []), task])
    else tops.push(task)
  }

  const earlierFirst = (a: Task, b: Task) => {
    const x = spans.get(a.id)!
    const y = spans.get(b.id)!
    return compare(x.startDay, y.startDay) || compare(x.endDay, y.endDay) || a.title.localeCompare(b.title, 'ru') || compare(a.id, b.id)
  }
  const rowOf = (task: Task, subtask: boolean): RoadmapRow => {
    const span = spans.get(task.id)!
    const person = users.get(task.responsibleId)
    const unit = person?.unitId ? units.get(person.unitId) : undefined
    return {
      task,
      subtask,
      responsible: { id: task.responsibleId, name: person ? fullName(person) : UNKNOWN_PERSON },
      unit: unit ? { id: unit.id, name: unit.name } : null,
      span,
      bar: placeBar(span, range),
      overdue: isOverdue(task, now),
      hot: task.priority === 'hot' && task.status !== 'done',
      tone: task.status === 'done' ? (task.cancelled ? 'cancelled' : 'done') : task.status === 'review' ? 'in_progress' : task.status,
    }
  }

  const groups = new Map<string, RoadmapGroup>()
  for (const top of tops.sort(earlierFirst)) {
    const row = rowOf(top, false)
    const key = grouping === 'responsible' ? `r:${row.responsible.id}` : `u:${row.unit?.id ?? ''}`
    let group = groups.get(key)
    if (!group) {
      group =
        grouping === 'responsible'
          ? { key, title: row.responsible.name, subtitle: row.unit?.name ?? null, rows: [], hot: 0, overdue: 0 }
          : { key, title: row.unit?.name ?? NO_UNIT_TITLE, subtitle: null, rows: [], hot: 0, overdue: 0 }
      groups.set(key, group)
    }
    group.rows.push(row, ...(children.get(top.id) ?? []).sort(earlierFirst).map((child) => rowOf(child, true)))
  }

  // Keys are `r:<user id>` or `u:<unit id>`; the key `u:` is the people without a unit, after all the units.
  const unitOrder = new Map([...units.keys()].map((id, index) => [id, index]))
  const orderOf = (group: RoadmapGroup) => unitOrder.get(group.key.slice(2)) ?? Number.MAX_SAFE_INTEGER
  const isOwner = (group: RoadmapGroup) => users.get(group.key.slice(2))?.role === 'owner'
  const ordered = [...groups.values()].sort((a, b) =>
    grouping === 'unit'
      ? orderOf(a) - orderOf(b) || a.title.localeCompare(b.title, 'ru')
      : Number(isOwner(b)) - Number(isOwner(a)) || a.title.localeCompare(b.title, 'ru') || compare(a.key, b.key),
  )
  for (const group of ordered) {
    group.hot = group.rows.filter((row) => row.hot).length
    group.overdue = group.rows.filter((row) => row.overdue).length
  }

  return {
    range,
    axis: buildAxis(range, scale),
    todayIndex: daysBetween(range.from, today),
    nowAt: nowOffset(range, now),
    groups: ordered,
    rowCount: tasks.length,
  }
}
