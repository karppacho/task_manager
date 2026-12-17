import { describe, expect, it } from 'vitest'
import { isOverdue, overdueAt } from './dates'
import {
  calculatePulse,
  loadLevel,
  PULSE_WEEKS,
  taskWeight,
  workingMs,
  type PulseEvent,
  type PulseFigures,
  type PulseTask,
} from './pulse'

// A hand-counted history. Moscow time throughout; the weeks around 2026-10-19 (Mon) .. 25 (Sun):
//   Mon 19, Tue 20, Wed 21, Thu 22, Fri 23 are working days, Sat 24 and Sun 25 are not.
const at = (date: string, time: string) => `${date}T${time}:00+03:00`
const MIN = 60_000

const ev = (taskId: string, type: string, when: string, actorId: string | null, payload: Record<string, unknown> = {}): PulseEvent => ({
  taskId,
  type,
  actorId,
  payload,
  at: when,
})

function task(id: string, patch: Partial<PulseTask> & Pick<PulseTask, 'responsibleId' | 'createdAt'>): PulseTask {
  return { id, status: 'done', priority: 'medium', dueDate: '2026-10-20', dueTime: null, declinedAt: null, ...patch }
}

const created = (id: string, when: string, to: string) => ev(id, 'task_created', when, 'o', { responsibleId: to })
const reassigned = (id: string, when: string, from: string, to: string) =>
  ev(id, 'task_updated', when, 'o', { changes: { responsibleId: { from, to } } })

const tasks: PulseTask[] = [
  // T1: a, due Tue 20 (no time: overdue from Wed 21 09:00)
  task('T1', { responsibleId: 'a', createdAt: at('2026-10-19', '10:00'), dueDate: '2026-10-20' }),
  // T2: made on the Friday evening before, due Wed 21 17:00
  task('T2', { responsibleId: 'a', createdAt: at('2026-10-16', '17:00'), dueDate: '2026-10-21', dueTime: '17:00' }),
  // T3: b -> a, a declined
  task('T3', { responsibleId: 'a', status: 'new', declinedAt: at('2026-10-19', '12:20'), createdAt: at('2026-10-19', '09:00') }),
  // T4: completed on Saturday, due Sat 12:00
  task('T4', { responsibleId: 'a', createdAt: at('2026-10-23', '10:00'), dueDate: '2026-10-24', dueTime: '12:00' }),
  // T5: cancelled
  task('T5', { responsibleId: 'a', createdAt: at('2026-10-22', '09:00') }),
  // T6: done Tue, sent back Thu: open again, due Tue 18:00
  task('T6', { responsibleId: 'a', status: 'in_progress', createdAt: at('2026-10-20', '09:00'), dueDate: '2026-10-20', dueTime: '18:00' }),
  // T7: open, due moved Wed 21 -> Fri 23
  task('T7', { responsibleId: 'a', status: 'in_progress', createdAt: at('2026-10-19', '09:00'), dueDate: '2026-10-23' }),
  // T8: the week before, late by one hour
  task('T8', { responsibleId: 'a', createdAt: at('2026-10-12', '09:00'), dueDate: '2026-10-13' }),
  // T9: waiting and hot, due Mon 26
  task('T9', { responsibleId: 'a', status: 'new', priority: 'hot', createdAt: at('2026-10-23', '15:00'), dueDate: '2026-10-26' }),
  // T10: in work, due Tue 27
  task('T10', { responsibleId: 'a', status: 'in_progress', createdAt: at('2026-10-23', '16:00'), dueDate: '2026-10-27' }),
  // T11: b -> c, c started
  task('T11', { responsibleId: 'c', status: 'in_progress', createdAt: at('2026-10-20', '09:00'), dueDate: '2026-10-30' }),
]

const events: PulseEvent[] = [
  created('T1', at('2026-10-19', '10:00'), 'a'),
  ev('T1', 'task_started', at('2026-10-19', '10:30'), 'a'),
  ev('T1', 'task_completed', at('2026-10-20', '15:00'), 'a'),

  created('T2', at('2026-10-16', '17:00'), 'a'),
  ev('T2', 'task_started', at('2026-10-19', '09:00'), 'a'),
  ev('T2', 'task_completed', at('2026-10-21', '18:00'), 'a'),

  created('T3', at('2026-10-19', '09:00'), 'b'),
  reassigned('T3', at('2026-10-19', '12:00'), 'b', 'a'),
  ev('T3', 'task_declined', at('2026-10-19', '12:20'), 'a'),

  created('T4', at('2026-10-23', '10:00'), 'a'),
  ev('T4', 'task_completed', at('2026-10-24', '11:00'), 'a'),

  created('T5', at('2026-10-22', '09:00'), 'a'),
  ev('T5', 'task_cancelled', at('2026-10-22', '10:00'), 'a'),

  created('T6', at('2026-10-20', '09:00'), 'a'),
  ev('T6', 'task_started', at('2026-10-20', '09:15'), 'a'),
  ev('T6', 'task_completed', at('2026-10-20', '10:00'), 'a'),
  ev('T6', 'task_reopened', at('2026-10-22', '10:00'), 'o'),

  created('T7', at('2026-10-19', '09:00'), 'a'),
  ev('T7', 'task_started', at('2026-10-19', '09:05'), 'a'),
  ev('T7', 'due_changed', at('2026-10-21', '11:00'), 'a', {
    from: { dueDate: '2026-10-21', dueTime: null },
    to: { dueDate: '2026-10-23', dueTime: null },
  }),

  created('T8', at('2026-10-12', '09:00'), 'a'),
  ev('T8', 'task_started', at('2026-10-12', '09:30'), 'a'),
  ev('T8', 'task_completed', at('2026-10-14', '10:00'), 'a'),

  created('T11', at('2026-10-20', '09:00'), 'b'),
  ev('T11', 'task_started', at('2026-10-20', '09:10'), 'b'),
  reassigned('T11', at('2026-10-20', '10:00'), 'b', 'c'),
  ev('T11', 'task_started', at('2026-10-20', '10:30'), 'c'),
]

const NOW = new Date(at('2026-10-25', '12:00')) // Sunday noon
const run = (period: 'week' | 'month', date: string) => calculatePulse({ tasks, events, period, at: date, now: NOW, userIds: ['a', 'b', 'c'] })
const person = (rows: PulseFigures[], id: string) => rows.find((row) => row.userId === id)!

describe('calculatePulse: the week of 19 October', () => {
  const rows = run('week', '2026-10-22')
  const a = person(rows, 'a')

  it('counts completions, with a reopened and a Saturday one in their own week, and leaves cancelled out', () => {
    // T1, T2, T4 (Saturday 24 belongs to the week closed on Sunday 25), T6 (reopened later, still done on Tue 20).
    // T5 cancelled, T8 the week before, T3 declined: none of them.
    expect(a.period.done).toBe(4)
  })

  it('counts «in time» by overdueAt at the moment of completion', () => {
    // T1 Tue 15:00 vs Wed 09:00: yes. T2 Wed 18:00 vs Wed 17:00: no. T4 Sat 11:00 vs Sat 12:00: yes. T6 Tue 10:00 vs 18:00: yes.
    expect(a.period.doneOnTime).toBe(3)
  })

  it('averages the time from getting the task to completing it', () => {
    // T1 29 h = 1740, T2 Fri 17:00 -> Wed 18:00 = 121 h = 7260, T4 25 h = 1500, T6 60: 10560 / 4 = 2640 min
    expect(a.period.avgCompletionMinutes).toBe(2640)
  })

  it('measures the reaction in working time and starts it again after a hand-over', () => {
    // T1 30, T2 Fri 17:00-24:00 (7 h) + Mon 00:00-09:00 (9 h) = 960 (the weekend drops out), T3 declined 20 after the
    // hand-over (b's 3 h before it are not a's), T4 completed with no start: Fri 10:00-24:00 = 840, T5 cancelled 60,
    // T6 15, T7 5: 1930 over 7 = 275.7 -> 276
    expect(a.period.reactions).toBe(7)
    expect(a.period.avgReactionMinutes).toBe(276)
    // T11: b reacted in 10; c is counted from the hand-over at 10:00 (30), not from the creation (90)
    expect(person(rows, 'b').period.avgReactionMinutes).toBe(10)
    expect(person(rows, 'c').period.avgReactionMinutes).toBe(30)
    // b never reacted to T3 before losing it
    expect(person(rows, 'b').period.reactions).toBe(1)
  })

  it('counts returns and deadline moves in the week they happened', () => {
    expect(a.period.reopened).toBe(1)
    expect(a.period.dueMoved).toBe(1)
  })

  it("shows the state right now: declined tasks are nobody's, the board decides what is overdue", () => {
    // Open and not declined: T6, T7 (both past due on Sunday), T9, T10.
    expect(a.now).toEqual({ inWork: 3, waiting: 1, overdue: 2 })
  })

  it('weighs the load: overdue 2 + 2, hot 3, plain 1 = 8: busy', () => {
    expect(a.load).toEqual({ score: 8, level: 'busy', open: 4 })
  })

  it('gives eight weeks, the last one being this week', () => {
    expect(a.weeks).toHaveLength(PULSE_WEEKS)
    expect(a.weeks[0]!.from).toBe('2026-08-31')
    expect(a.weeks[7]).toEqual({ from: '2026-10-19', done: 4, doneOnTime: 3, avgReactionMinutes: 276 })
    // T8: done Wed 14 10:00 against Wed 14 09:00 (due 13, no time): late; reacted in 30
    expect(a.weeks[6]).toEqual({ from: '2026-10-12', done: 1, doneOnTime: 0, avgReactionMinutes: 30 })
    expect(a.weeks[5]).toEqual({ from: '2026-10-05', done: 0, doneOnTime: 0, avgReactionMinutes: null })
  })

  it('knows nothing about people without tasks', () => {
    const [nobody] = calculatePulse({ tasks, events, period: 'week', at: '2026-10-22', now: NOW, userIds: ['nobody'] })
    expect(nobody!.period).toEqual({
      done: 0,
      doneOnTime: 0,
      avgCompletionMinutes: null,
      avgReactionMinutes: null,
      reactions: 0,
      reopened: 0,
      dueMoved: 0,
    })
    expect(nobody!.load).toEqual({ score: 0, level: 'free', open: 0 })
  })
})

describe('calculatePulse: the month and the earlier week', () => {
  it('adds T8 to October', () => {
    const a = person(run('month', '2026-10-15'), 'a')
    // 4 + T8; T8 took 2940 min: (10560 + 2940) / 5 = 2700
    expect(a.period.done).toBe(5)
    expect(a.period.doneOnTime).toBe(3)
    expect(a.period.avgCompletionMinutes).toBe(2700)
  })

  it('counts the earlier week on its own', () => {
    const a = person(run('week', '2026-10-14'), 'a')
    expect(a.period.done).toBe(1)
    expect(a.period.doneOnTime).toBe(0)
    expect(a.period.reopened).toBe(0)
  })
})

describe('the board and the rating disagree before 09:00', () => {
  const late = [task('L', { responsibleId: 'a', status: 'in_progress', createdAt: at('2026-10-20', '09:00'), dueDate: '2026-10-22' })]
  const history = [created('L', at('2026-10-20', '09:00'), 'a'), ev('L', 'task_completed', at('2026-10-23', '08:30'), 'a')]
  const early = new Date(at('2026-10-23', '08:00'))

  it('«просрочено сейчас» at 08:00 the next day matches the board', () => {
    const [a] = calculatePulse({ tasks: late, events: [], period: 'week', at: '2026-10-22', now: early, userIds: ['a'] })
    expect(isOverdue(late[0]!, early)).toBe(true)
    expect(a!.now.overdue).toBe(1)
    // the rating's rule is not there yet
    expect(overdueAt(late[0]!).getTime()).toBeGreaterThan(early.getTime())
  })

  it('«в срок» follows the rating: a completion at 08:30 the next day is on time', () => {
    const done = [{ ...late[0]!, status: 'done' as const }]
    const [a] = calculatePulse({ tasks: done, events: history, period: 'week', at: '2026-10-22', now: early, userIds: ['a'] })
    expect(a!.period).toMatchObject({ done: 1, doneOnTime: 1 })
  })

  it('uses the deadline the task had when it was completed, not the moved one', () => {
    const moved = [task('M', { responsibleId: 'a', createdAt: at('2026-10-19', '09:00'), dueDate: '2026-10-30' })]
    const trail = [
      created('M', at('2026-10-19', '09:00'), 'a'),
      ev('M', 'task_completed', at('2026-10-22', '12:00'), 'a'),
      ev('M', 'task_reopened', at('2026-10-23', '09:00'), 'o'),
      ev('M', 'due_changed', at('2026-10-23', '09:30'), 'a', {
        from: { dueDate: '2026-10-21', dueTime: null },
        to: { dueDate: '2026-10-30', dueTime: null },
      }),
    ]
    const [a] = calculatePulse({ tasks: moved, events: trail, period: 'week', at: '2026-10-22', now: NOW, userIds: ['a'] })
    // done Thu 22 12:00 against the old deadline (overdue from Thu 22 09:00): late
    expect(a!.period).toMatchObject({ done: 1, doneOnTime: 0, reopened: 1, dueMoved: 1 })
  })
})

describe('the last 30 days («в срок за 30 дней»)', () => {
  it('counts completions from 29 days back to today by Moscow time, whatever the period', () => {
    // NOW is Sunday 2026-10-25: the window is 2026-09-26 .. 2026-10-25.
    const spread = [
      task('E1', { responsibleId: 'a', createdAt: at('2026-09-20', '10:00'), dueDate: '2026-09-30' }),
      task('E2', { responsibleId: 'a', createdAt: at('2026-09-20', '10:00'), dueDate: '2026-09-21' }),
      task('E3', { responsibleId: 'a', createdAt: at('2026-10-01', '10:00'), dueDate: '2026-10-02' }),
    ]
    const history = [
      created('E1', at('2026-09-20', '10:00'), 'a'),
      ev('E1', 'task_completed', at('2026-09-26', '10:00'), 'a'), // day −29, on time: in
      created('E2', at('2026-09-20', '10:00'), 'a'),
      ev('E2', 'task_completed', at('2026-09-25', '23:00'), 'a'), // day −30: out
      created('E3', at('2026-10-01', '10:00'), 'a'),
      ev('E3', 'task_completed', at('2026-10-06', '10:00'), 'a'), // late: in, not on time
    ]
    for (const period of ['week', 'month'] as const) {
      const [a] = calculatePulse({ tasks: spread, events: history, period, at: '2026-10-22', now: NOW, userIds: ['a'] })
      expect(a!.last30).toEqual({ done: 2, doneOnTime: 1 })
    }
  })
})

describe('workingMs', () => {
  it('drops Saturday and Sunday whole', () => {
    expect(workingMs(at('2026-10-23', '17:00'), at('2026-10-26', '09:00')) / MIN).toBe(960)
  })
  it('counts a working day as it is', () => {
    expect(workingMs(at('2026-10-20', '09:00'), at('2026-10-20', '09:20')) / MIN).toBe(20)
  })
  it('is nothing on a day off', () => {
    expect(workingMs(at('2026-10-24', '09:00'), at('2026-10-24', '18:00'))).toBe(0)
  })
})

describe('the workload scale', () => {
  it('cuts at 5 and 12', () => {
    expect([0, 5, 6, 12, 13].map(loadLevel)).toEqual(['free', 'free', 'busy', 'busy', 'overloaded'])
  })
  it('weighs hot above due-today above plain', () => {
    const base = { status: 'in_progress' as const, dueDate: '2026-10-27', dueTime: null }
    const now = new Date(at('2026-10-25', '12:00'))
    expect(taskWeight({ ...base, priority: 'hot' }, now)).toBe(3)
    expect(taskWeight({ ...base, priority: 'medium', dueDate: '2026-10-25' }, now)).toBe(2)
    expect(taskWeight({ ...base, priority: 'medium', dueDate: '2026-10-20' }, now)).toBe(2)
    expect(taskWeight({ ...base, priority: 'low' }, now)).toBe(1)
  })
})
