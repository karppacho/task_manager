import { describe, expect, it } from 'vitest'
import type { DirectoryItem, Task, UserDto } from '@task-manager/shared/model'
import {
  DAY_WIDTH,
  MAX_DAYS_AFTER_TODAY,
  MAX_DAYS_BEFORE_TODAY,
  NO_UNIT_TITLE,
  addDays,
  buildAxis,
  buildRange,
  buildRoadmap,
  dayNumber,
  daysBetween,
  isoOfDay,
  nowOffset,
  placeBar,
  placeBarWithDue,
  taskSpan,
  weekday,
  type RoadmapInput,
  type TimeRange,
} from './layout'

// 2026-10-29 is a Thursday; the week is 26 Oct (Monday) to 1 Nov (Sunday).
const TODAY = '2026-10-29'
// Noon in Moscow on TODAY.
const NOW = new Date('2026-10-29T09:00:00Z')

const person = (id: string, firstName: string, extra: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName,
  lastName: '',
  role: 'member',
  managerId: 'owner',
  jobTitle: '',
  positionId: null,
  unitId: null,
  officeId: null,
  phone: null,
  email: null,
  lastLoginAt: null,
  isAdmin: false,
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...extra,
})

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id,
  parentId: null,
  title: id,
  description: '',
  authorId: 'owner',
  responsibleId: 'anna',
  divisionScope: 'unspecified',
  divisionId: null,
  coexecutorIds: [],
  observerIds: [],
  status: 'in_progress',
  priority: 'medium',
  dueDate: '2026-11-05',
  dueTime: null,
  startDate: null,
  requiresDocument: false,
  requireResultComment: false,
  resultComment: null,
  lastSubmittedAt: null,
  cancelled: false,
  createdAt: '2026-10-20T09:00:00.000Z',
  updatedAt: '2026-10-20T09:00:00.000Z',
  completedAt: null,
  seenAt: null,
  startedAt: null,
  declinedAt: null,
  declineComment: null,
  attachmentCount: 0,
  checklist: { done: 0, total: 0 },
  subtasks: { done: 0, total: 0 },
  commentCount: 0,
  ...extra,
})

const OWNER = person('owner', 'Собственник', { role: 'owner', managerId: null })
const USERS = new Map(
  [
    OWNER,
    person('anna', 'Анна', { unitId: 'design' }),
    person('boris', 'Борис', { unitId: 'design' }),
    person('clara', 'Клара', { unitId: 'support' }),
    person('dan', 'Дан'),
    // A unit the directory no longer lists.
    person('erik', 'Эрик', { unitId: 'gone' }),
  ].map((user) => [user.id, user]),
)
// The company lists the support unit before the design one: the order is the list's, not the alphabet's.
const UNITS = new Map<string, DirectoryItem>([
  ['support', { id: 'support', name: 'Служба поддержки' }],
  ['design', { id: 'design', name: 'Дизайн' }],
])

const input = (tasks: Task[], extra: Partial<RoadmapInput> = {}): RoadmapInput => ({
  tasks,
  users: USERS,
  units: UNITS,
  now: NOW,
  today: TODAY,
  scale: 'weeks',
  grouping: 'responsible',
  showDone: false,
  ...extra,
})

const rowIds = (group: { rows: { task: Task }[] }) => group.rows.map((row) => row.task.id)

describe('days', () => {
  it('counts whole days and turns them back into dates', () => {
    expect(dayNumber('1970-01-01')).toBe(0)
    expect(daysBetween('2026-10-29', '2026-11-02')).toBe(4)
    expect(daysBetween('2026-11-02', '2026-10-29')).toBe(-4)
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02')
    expect(isoOfDay(dayNumber('2028-02-29'))).toBe('2028-02-29')
  })

  it('knows the weekday, Monday first', () => {
    expect(weekday('2026-10-26')).toBe(0)
    expect(weekday(TODAY)).toBe(3)
    expect(weekday('2026-11-01')).toBe(6)
    expect(weekday('1969-12-29')).toBe(0)
  })
})

describe('taskSpan', () => {
  it('starts on the Moscow day the task was set', () => {
    expect(taskSpan({ createdAt: '2026-10-20T09:00:00.000Z', dueDate: '2026-10-25' })).toEqual({ startDay: '2026-10-20', endDay: '2026-10-25' })
    // 21:30 UTC is already the next day in Moscow (UTC+3).
    expect(taskSpan({ createdAt: '2026-10-20T21:30:00.000Z', dueDate: '2026-10-25' }).startDay).toBe('2026-10-21')
    expect(taskSpan({ createdAt: '2026-10-20T20:59:59.000Z', dueDate: '2026-10-25' }).startDay).toBe('2026-10-20')
  })

  it('is one day when the due day is not after the day it was set', () => {
    expect(taskSpan({ createdAt: '2026-10-20T09:00:00.000Z', dueDate: '2026-10-20' })).toEqual({ startDay: '2026-10-20', endDay: '2026-10-20' })
    expect(taskSpan({ createdAt: '2026-10-20T09:00:00.000Z', dueDate: '2026-10-15' })).toEqual({ startDay: '2026-10-20', endDay: '2026-10-20' })
  })

  it('draws a task with a damaged timestamp on its due day', () => {
    expect(taskSpan({ createdAt: 'не дата', dueDate: '2026-10-25' })).toEqual({ startDay: '2026-10-25', endDay: '2026-10-25' })
  })
})

describe('buildRange', () => {
  const span = (startDay: string, endDay: string) => ({ startDay, endDay })

  it('keeps today inside even with nothing to show', () => {
    for (const scale of ['weeks', 'months'] as const) {
      const range = buildRange([], TODAY, scale)
      expect(range.from <= TODAY && TODAY <= range.to).toBe(true)
      expect(range.days).toBe(daysBetween(range.from, range.to) + 1)
    }
  })

  it('weeks: whole weeks, Monday to Sunday, with room before the first and after the last bar', () => {
    const range = buildRange([span('2026-09-10', '2026-12-20')], TODAY, 'weeks')
    expect(weekday(range.from)).toBe(0)
    expect(weekday(range.to)).toBe(6)
    expect(range.days % 7).toBe(0)
    expect(range.from <= addDays('2026-09-10', -7)).toBe(true)
    expect(range.to >= addDays('2026-12-20', 21)).toBe(true)
    expect(daysBetween(range.from, '2026-09-10')).toBeLessThan(7 + 7)
  })

  it('weeks: a short list is still wider than a screen', () => {
    expect(buildRange([span('2026-10-27', '2026-10-28')], TODAY, 'weeks').days * DAY_WIDTH.weeks).toBeGreaterThan(1800)
  })

  it('months: whole months', () => {
    const range = buildRange([span('2026-09-10', '2026-12-20')], TODAY, 'months')
    expect(range.from.endsWith('-01')).toBe(true)
    expect(addDays(range.to, 1).endsWith('-01')).toBe(true)
    expect(range.from <= '2026-08-27').toBe(true)
    expect(range.to >= '2027-01-01').toBe(true)
    expect(range.days).toBeGreaterThanOrEqual(150)
  })

  it('includes today when every task is in the past or in the future', () => {
    const past = buildRange([span('2026-01-10', '2026-02-10')], TODAY, 'weeks')
    expect(past.from <= TODAY && TODAY <= past.to).toBe(true)
    const future = buildRange([span('2027-03-01', '2027-04-01')], TODAY, 'months')
    expect(future.from <= TODAY && TODAY <= future.to).toBe(true)
  })

  it('cuts off a mistyped year instead of building a timeline of centuries', () => {
    const far = buildRange([span('1999-01-01', '9999-12-31')], TODAY, 'weeks')
    expect(far.days).toBeLessThanOrEqual(MAX_DAYS_BEFORE_TODAY + MAX_DAYS_AFTER_TODAY + 2 * 7 + 2)
    expect(far.from <= TODAY && TODAY <= far.to).toBe(true)
    const months = buildRange([span('1999-01-01', '9999-12-31')], TODAY, 'months')
    expect(months.days).toBeLessThanOrEqual(MAX_DAYS_BEFORE_TODAY + MAX_DAYS_AFTER_TODAY + 2 * 31)
  })
})

describe('placeBar', () => {
  const range: TimeRange = { from: '2026-10-19', to: '2026-12-13', days: 56 }

  it('counts both ends in', () => {
    expect(placeBar({ startDay: '2026-10-19', endDay: '2026-10-19' }, range)).toEqual({ start: 0, end: 0, clippedStart: false, clippedEnd: false })
    expect(placeBar({ startDay: '2026-10-20', endDay: '2026-10-29' }, range)).toEqual({ start: 1, end: 10, clippedStart: false, clippedEnd: false })
    expect(placeBar({ startDay: '2026-12-13', endDay: '2026-12-13' }, range)).toMatchObject({ start: 55, end: 55 })
  })

  it('cuts a bar at the edges and says so', () => {
    expect(placeBar({ startDay: '2026-10-01', endDay: '2026-10-22' }, range)).toEqual({ start: 0, end: 3, clippedStart: true, clippedEnd: false })
    expect(placeBar({ startDay: '2026-12-01', endDay: '2027-02-01' }, range)).toEqual({ start: 43, end: 55, clippedStart: false, clippedEnd: true })
    // Entirely before the range: a day at its edge, and its real end is not on the timeline either.
    expect(placeBar({ startDay: '2025-01-01', endDay: '2025-01-10' }, range)).toEqual({ start: 0, end: 0, clippedStart: true, clippedEnd: true })
  })

  it('stands with another due day, never ending before the day the task was set', () => {
    const span = { startDay: '2026-10-20', endDay: '2026-10-29' }
    expect(placeBarWithDue(span, '2026-11-02', range)).toMatchObject({ start: 1, end: 14 })
    expect(placeBarWithDue(span, '2026-10-01', range)).toMatchObject({ start: 1, end: 1 })
  })
})

describe('nowOffset', () => {
  const range: TimeRange = { from: '2026-10-19', to: '2026-12-13', days: 56 }

  it('puts the line at the Moscow time inside today', () => {
    expect(nowOffset(range, NOW)).toBeCloseTo(10.5, 5)
    // 21:00 UTC is midnight in Moscow: the start of the next day.
    expect(nowOffset(range, new Date('2026-10-28T21:00:00Z'))).toBeCloseTo(10, 5)
    expect(nowOffset(range, new Date('2026-10-29T20:59:00Z'))).toBeCloseTo(10 + (23 * 60 + 59) / 1440, 5)
  })
})

describe('buildAxis', () => {
  const weeks: TimeRange = { from: '2026-10-19', to: '2026-12-13', days: 56 }

  it('weeks scale: a cell per week named by its dates, a cell per day', () => {
    const axis = buildAxis(weeks, 'weeks')
    expect(axis.upper).toHaveLength(8)
    expect(axis.upper[0]).toMatchObject({ start: 0, days: 7 })
    expect(axis.upper[0]!.label).toContain('19')
    expect(axis.upper[1]).toMatchObject({ start: 7, days: 7 })
    expect(axis.upper[1]!.label).toContain('ноября')
    expect(axis.lower).toHaveLength(56)
    expect(axis.lower[0]).toMatchObject({ start: 0, days: 1, label: '19', weekend: false })
    expect(axis.lower[12]).toMatchObject({ label: '31', weekend: true })
  })

  it('weeks scale: weekends shaded, a strong line between weeks', () => {
    const axis = buildAxis(weeks, 'weeks')
    expect(axis.weekends).toHaveLength(8)
    expect(axis.weekends[0]).toEqual({ start: 5, days: 2 })
    expect(axis.rules.map((rule) => rule.at)).toEqual([7, 14, 21, 28, 35, 42, 49])
    expect(axis.rules.every((rule) => rule.strong)).toBe(true)
  })

  it('weeks scale: a range cut in the middle of a week keeps its partial cells', () => {
    const axis = buildAxis({ from: '2026-10-29', to: '2026-11-04', days: 7 }, 'weeks')
    expect(axis.upper.map((cell) => [cell.start, cell.days])).toEqual([
      [0, 4],
      [4, 3],
    ])
    expect(axis.weekends).toEqual([{ start: 2, days: 2 }])
  })

  const months: TimeRange = { from: '2026-10-01', to: '2027-02-28', days: 151 }

  it('months scale: a cell per month, the lengths add up to the range', () => {
    const axis = buildAxis(months, 'months')
    expect(axis.upper.map((cell) => cell.days)).toEqual([31, 30, 31, 31, 28])
    expect(axis.upper.reduce((sum, cell) => sum + cell.days, 0)).toBe(months.days)
    expect(axis.upper[0]).toMatchObject({ start: 0, label: 'Октябрь 2026' })
    expect(axis.upper[4]).toMatchObject({ start: 123, label: 'Февраль 2027' })
    expect(axis.weekends).toEqual([])
  })

  it('months scale: weeks named by their Monday, the first one only if it begins on one', () => {
    const axis = buildAxis(months, 'months')
    // 1 Oct 2026 is a Thursday: the first cell is the rest of that week.
    expect(axis.lower[0]).toEqual({ start: 0, days: 4, label: '' })
    expect(axis.lower[1]).toEqual({ start: 4, days: 7, label: '5' })
    expect(axis.lower.reduce((sum, cell) => sum + cell.days, 0)).toBe(months.days)
    expect(buildAxis({ from: '2026-11-01', to: '2026-11-30', days: 30 }, 'months').lower[0]).toEqual({ start: 0, days: 1, label: '' })
    expect(buildAxis({ from: '2026-06-01', to: '2026-06-30', days: 30 }, 'months').lower[0]).toEqual({ start: 0, days: 7, label: '1' })
  })

  it('months scale: strong lines between months, fainter ones between weeks', () => {
    const axis = buildAxis(months, 'months')
    expect(axis.rules.filter((rule) => rule.strong).map((rule) => rule.at)).toEqual([31, 61, 92, 123])
    const faint = axis.rules.filter((rule) => !rule.strong).map((rule) => rule.at)
    expect(faint[0]).toBe(4)
    expect(faint.every((at) => weekday(addDays(months.from, at)) === 0)).toBe(true)
    // 1 Feb 2027 is a Monday: that day has the one line, the strong one.
    expect(weekday(addDays(months.from, 123))).toBe(0)
    expect(axis.rules.filter((rule) => rule.at === 123)).toEqual([{ at: 123, strong: true }])
    expect(axis.rules.map((rule) => rule.at)).toEqual([...axis.rules.map((rule) => rule.at)].sort((a, b) => a - b))
  })
})

describe('buildRoadmap: rows', () => {
  it('draws a bar from the day the task was set to its due day', () => {
    const roadmap = buildRoadmap(input([task('t1', { createdAt: '2026-10-20T09:00:00Z', dueDate: '2026-11-02' })]))
    const row = roadmap.groups[0]!.rows[0]!
    expect(row.span).toEqual({ startDay: '2026-10-20', endDay: '2026-11-02' })
    expect(daysBetween(roadmap.range.from, '2026-10-20')).toBe(row.bar.start)
    expect(row.bar.end - row.bar.start + 1).toBe(14)
  })

  it('makes a one-day bar of a task due before it was set', () => {
    const roadmap = buildRoadmap(input([task('t1', { createdAt: '2026-10-27T09:00:00Z', dueDate: '2026-10-22' })]))
    const row = roadmap.groups[0]!.rows[0]!
    expect(row.span).toEqual({ startDay: '2026-10-27', endDay: '2026-10-27' })
    expect(row.bar.end).toBe(row.bar.start)
  })

  it('marks overdue and «Горит» tasks apart', () => {
    const roadmap = buildRoadmap(
      input([
        task('late', { dueDate: '2026-10-27' }),
        task('today', { dueDate: TODAY }),
        task('timed', { dueDate: TODAY, dueTime: '11:00' }),
        task('fire', { priority: 'hot', dueDate: '2026-11-02' }),
        task('both', { priority: 'hot', dueDate: '2026-10-28' }),
      ]),
    )
    const rows = new Map(roadmap.groups.flatMap((group) => group.rows).map((row) => [row.task.id, row]))
    expect(rows.get('late')).toMatchObject({ overdue: true, hot: false })
    // The board's rule: a date-only task lasts the whole day; a timed one is late from the first minute past it (it is 12:00).
    expect(rows.get('today')).toMatchObject({ overdue: false })
    expect(rows.get('timed')).toMatchObject({ overdue: true })
    expect(rows.get('fire')).toMatchObject({ overdue: false, hot: true })
    expect(rows.get('both')).toMatchObject({ overdue: true, hot: true })
    expect(roadmap.groups[0]).toMatchObject({ hot: 2, overdue: 3 })
  })

  it('tones the bars by what the task is', () => {
    const roadmap = buildRoadmap(
      input(
        [
          task('new', { status: 'new' }),
          task('work', { status: 'in_progress' }),
          task('done', { status: 'done', completedAt: '2026-10-25T09:00:00Z' }),
          task('cancelled', { status: 'done', cancelled: true, completedAt: '2026-10-25T09:00:00Z' }),
        ],
        { showDone: true },
      ),
    )
    const tones = Object.fromEntries(roadmap.groups.flatMap((group) => group.rows).map((row) => [row.task.id, row.tone]))
    expect(tones).toEqual({ new: 'new', work: 'in_progress', done: 'done', cancelled: 'cancelled' })
  })

  it('a completed task is not «Горит» any more', () => {
    const roadmap = buildRoadmap(input([task('t1', { status: 'done', priority: 'hot' })], { showDone: true }))
    expect(roadmap.groups[0]!.rows[0]).toMatchObject({ hot: false })
  })

  it('leaves out completed and cancelled tasks unless asked', () => {
    const tasks = [task('open'), task('done', { status: 'done' }), task('cancelled', { status: 'done', cancelled: true })]
    expect(buildRoadmap(input(tasks)).groups.flatMap(rowIds)).toEqual(['open'])
    expect(buildRoadmap(input(tasks)).rowCount).toBe(1)
    expect(buildRoadmap(input(tasks, { showDone: true })).groups.flatMap(rowIds).sort()).toEqual(['cancelled', 'done', 'open'])
  })

  it('has no groups for no tasks, and still a timeline with today on it', () => {
    const roadmap = buildRoadmap(input([]))
    expect(roadmap.groups).toEqual([])
    expect(roadmap.rowCount).toBe(0)
    expect(roadmap.todayIndex).toBeGreaterThanOrEqual(0)
    expect(roadmap.todayIndex).toBeLessThan(roadmap.range.days)
  })

  it('covers every bar and today with the timeline', () => {
    const roadmap = buildRoadmap(input([task('a', { createdAt: '2026-08-03T09:00:00Z', dueDate: '2026-09-01' }), task('b', { createdAt: '2026-10-28T09:00:00Z', dueDate: '2027-01-15' })]))
    const { range } = roadmap
    expect(range.from <= '2026-08-03' && '2027-01-15' <= range.to).toBe(true)
    expect(roadmap.todayIndex).toBe(daysBetween(range.from, TODAY))
    for (const row of roadmap.groups.flatMap((group) => group.rows)) {
      expect(row.bar.clippedStart || row.bar.clippedEnd).toBe(false)
    }
  })

  it('says when a due day is not on the timeline (a mistyped year), so that no grip is offered on a bar cut short', () => {
    const roadmap = buildRoadmap(
      input([
        task('far', { dueDate: '9999-12-31' }),
        task('ancient', { createdAt: '2020-01-01T09:00:00Z', dueDate: '2020-02-01' }),
        task('normal', { dueDate: '2026-11-05' }),
      ]),
    )
    const rows = new Map(roadmap.groups.flatMap((group) => group.rows).map((row) => [row.task.id, row]))
    expect(rows.get('far')!.bar).toMatchObject({ clippedEnd: true, end: roadmap.range.days - 1 })
    expect(rows.get('ancient')!.bar).toMatchObject({ clippedEnd: true, clippedStart: true, start: 0, end: 0 })
    expect(rows.get('normal')!.bar).toMatchObject({ clippedEnd: false, clippedStart: false })
    // The timeline itself stays within its cap.
    expect(roadmap.range.days).toBeLessThanOrEqual(MAX_DAYS_BEFORE_TODAY + MAX_DAYS_AFTER_TODAY + 2 * 7 + 2)
  })

  it('sorts a group by the day the tasks were set, then by the due day', () => {
    const roadmap = buildRoadmap(
      input([
        task('late-start', { createdAt: '2026-10-25T09:00:00Z', dueDate: '2026-10-30' }),
        task('early-long', { createdAt: '2026-10-20T09:00:00Z', dueDate: '2026-11-20' }),
        task('early-short', { createdAt: '2026-10-20T09:00:00Z', dueDate: '2026-10-30' }),
      ]),
    )
    expect(rowIds(roadmap.groups[0]!)).toEqual(['early-short', 'early-long', 'late-start'])
  })
})

describe('buildRoadmap: subtasks', () => {
  const parent = task('parent', { responsibleId: 'anna', createdAt: '2026-10-20T09:00:00Z', dueDate: '2026-11-10', subtasks: { done: 0, total: 2 } })
  const late = task('sub-late', { parentId: 'parent', responsibleId: 'boris', createdAt: '2026-10-22T09:00:00Z', dueDate: '2026-11-01' })
  const early = task('sub-early', { parentId: 'parent', responsibleId: 'anna', createdAt: '2026-10-21T09:00:00Z', dueDate: '2026-10-30' })
  const other = task('other', { responsibleId: 'anna', createdAt: '2026-10-21T09:00:00Z', dueDate: '2026-10-31' })

  it('puts subtasks right under their task, earliest first, even when other tasks of the group lie between', () => {
    // `other` was set between the task and its subtasks.
    const roadmap = buildRoadmap(input([late, other, parent, early]))
    expect(roadmap.groups).toHaveLength(1)
    expect(rowIds(roadmap.groups[0]!)).toEqual(['parent', 'sub-early', 'sub-late', 'other'])
    expect(roadmap.groups[0]!.rows.map((row) => row.subtask)).toEqual([false, true, true, false])
  })

  it('keeps a subtask in the group of its task, whoever it belongs to', () => {
    const byPerson = buildRoadmap(input([parent, late, early]))
    expect(byPerson.groups.map((group) => group.title)).toEqual(['Анна'])
    expect(byPerson.groups[0]!.rows.find((row) => row.task.id === 'sub-late')!.responsible).toEqual({ id: 'boris', name: 'Борис' })
    const byUnit = buildRoadmap(input([parent, late, early], { grouping: 'unit' }))
    expect(byUnit.groups.map((group) => group.title)).toEqual(['Дизайн'])
  })

  it('shows a subtask whose task is not drawn as a row of its own, in its own responsible’s group', () => {
    // The task is not in the list (not visible to the viewer).
    const roadmap = buildRoadmap(input([late, early]))
    expect(roadmap.groups.map((group) => group.title)).toEqual(['Анна', 'Борис'])
    expect(roadmap.groups.flatMap((group) => group.rows).every((row) => !row.subtask)).toBe(true)
  })

  it('does the same when the task is completed and hidden, and the subtask is not', () => {
    const done = { ...parent, status: 'done' as const }
    const hidden = buildRoadmap(input([done, late, early]))
    expect(hidden.groups.flatMap(rowIds).sort()).toEqual(['sub-early', 'sub-late'])
    expect(hidden.groups.flatMap((group) => group.rows).every((row) => !row.subtask)).toBe(true)
    // Shown, the task takes its subtasks back.
    const shown = buildRoadmap(input([done, late, early], { showDone: true }))
    expect(shown.groups.flatMap((group) => group.rows.map((row) => [row.task.id, row.subtask]))).toEqual([
      ['parent', false],
      ['sub-early', true],
      ['sub-late', true],
    ])
  })

  it('hides a completed subtask like any other completed task', () => {
    const closed = { ...early, status: 'done' as const }
    expect(buildRoadmap(input([parent, late, closed])).groups.flatMap(rowIds)).toEqual(['parent', 'sub-late'])
  })

  it('does not hang on a subtask of a subtask or of itself', () => {
    const loop = task('loop', { parentId: 'loop' })
    const deep = task('deep', { parentId: 'sub-early' })
    const roadmap = buildRoadmap(input([parent, early, deep, loop]))
    expect(roadmap.groups.flatMap(rowIds).sort()).toEqual(['deep', 'loop', 'parent', 'sub-early'])
    expect(roadmap.groups.flatMap((group) => group.rows).find((row) => row.task.id === 'deep')!.subtask).toBe(false)
  })
})

describe('buildRoadmap: grouping by responsible', () => {
  const tasks = [
    task('anna', { responsibleId: 'anna' }),
    task('clara', { responsibleId: 'clara' }),
    task('dan', { responsibleId: 'dan' }),
    task('owner', { responsibleId: 'owner' }),
    task('boris', { responsibleId: 'boris' }),
  ]

  it('has a group per responsible: the owner first, the rest by name', () => {
    const roadmap = buildRoadmap(input(tasks))
    expect(roadmap.groups.map((group) => group.title)).toEqual(['Собственник', 'Анна', 'Борис', 'Дан', 'Клара'])
  })

  it('names the unit next to the person', () => {
    const roadmap = buildRoadmap(input(tasks))
    expect(roadmap.groups.map((group) => group.subtitle)).toEqual([null, 'Дизайн', 'Дизайн', null, 'Служба поддержки'])
  })

  it('has unique keys', () => {
    const roadmap = buildRoadmap(input(tasks))
    expect(new Set(roadmap.groups.map((group) => group.key)).size).toBe(roadmap.groups.length)
  })

  it('names a responsible the directory does not list', () => {
    const roadmap = buildRoadmap(input([task('ghost', { responsibleId: 'nobody' })]))
    expect(roadmap.groups[0]).toMatchObject({ title: 'Неизвестный пользователь', subtitle: null })
  })
})

describe('buildRoadmap: grouping by unit', () => {
  const tasks = [
    task('anna', { responsibleId: 'anna' }),
    task('boris', { responsibleId: 'boris' }),
    task('clara', { responsibleId: 'clara' }),
    task('dan', { responsibleId: 'dan' }),
    task('erik', { responsibleId: 'erik' }),
    task('ghost', { responsibleId: 'nobody' }),
  ]

  it('has a group per unit of the responsible, in the order the company lists them, and «Без отдела» last', () => {
    const roadmap = buildRoadmap(input(tasks, { grouping: 'unit' }))
    expect(roadmap.groups.map((group) => group.title)).toEqual(['Служба поддержки', 'Дизайн', NO_UNIT_TITLE])
    expect(roadmap.groups.map(rowIds)).toEqual([['clara'], ['anna', 'boris'], ['dan', 'erik', 'ghost']])
  })

  it('has no unit named next to a group', () => {
    expect(buildRoadmap(input(tasks, { grouping: 'unit' })).groups.every((group) => group.subtitle === null)).toBe(true)
  })

  it('counts hot and overdue tasks per group', () => {
    const roadmap = buildRoadmap(
      input(
        [task('a', { responsibleId: 'anna', priority: 'hot' }), task('b', { responsibleId: 'boris', dueDate: '2026-10-20' }), task('c', { responsibleId: 'clara' })],
        { grouping: 'unit' },
      ),
    )
    expect(roadmap.groups.map((group) => [group.title, group.hot, group.overdue])).toEqual([
      ['Служба поддержки', 0, 0],
      ['Дизайн', 1, 1],
    ])
  })
})
