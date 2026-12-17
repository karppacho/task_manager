import { describe, expect, it } from 'vitest'
import {
  calculateRating,
  lastWorkdayOfWeek,
  monthBounds,
  rankRating,
  weekBounds,
  workdaysBetween,
  type RatingDueRequest,
  type RatingEvent,
  type RatingTask,
} from './calc'

const at = (date: string, time = '12:00') => new Date(`${date}T${time}:00+03:00`)

let n = 0
const task = (over: Partial<RatingTask> = {}): RatingTask => ({
  id: `t${(n += 1)}`,
  authorId: 'author',
  responsibleId: 'u1',
  status: 'in_progress',
  cancelled: false,
  dueDate: '2026-10-30',
  dueTime: null,
  completedAt: null,
  seenAt: null,
  startedAt: null,
  declinedAt: null,
  ...over,
})

interface Run {
  tasks?: RatingTask[]
  events?: RatingEvent[]
  dueRequests?: RatingDueRequest[]
  from?: string
  to?: string
  now?: string
  /** Moscow time of `now`, 12:00 by default. */
  nowTime?: string
}
const score = (run: Run, user = 'u1') =>
  calculateRating({
    tasks: run.tasks ?? [],
    events: run.events ?? [],
    dueRequests: run.dueRequests ?? [],
    from: run.from ?? '2026-10-26',
    to: run.to ?? '2026-11-01',
    now: at(run.now ?? '2026-10-30', run.nowTime),
  }).get(user)

const done = (completed: string, over: Partial<RatingTask> = {}) => task({ status: 'done', completedAt: at(completed), ...over })

describe('rating calculation', () => {
  it.each([
    ['early', '2026-10-26', '2026-10-30', 1, 12],
    ['on time', '2026-10-30', '2026-10-30', 1, 10],
    ['late', '2026-10-28', '2026-10-26', 0, -2],
  ] as const)('scores a shared task completed %s separately for its author and teammate', (_when, completed, dueDate, doneOnTime, teammatePoints) => {
    const shared = done(completed, { authorId: 'u1', responsibleId: 'u2', responsibleIds: ['u2', 'u1'], dueDate })
    expect(score({ tasks: [shared] }, 'u1')).toEqual({ points: 2, done: 1, doneOnTime })
    expect(score({ tasks: [shared] }, 'u2')).toEqual({ points: teammatePoints, done: 1, doneOnTime })
  })

  it('accrues no initial or daily overdue penalty for an open self-assigned task', () => {
    const open = task({ authorId: 'u1', dueDate: '2026-10-26' })
    expect(score({ tasks: [open], now: '2026-10-30' })).toBeUndefined()
  })

  it('keeps the original overdue history and charges a later teammate only from their assignment', () => {
    const shared = task({ dueDate: '2026-10-26', responsibleIds: ['u1', 'u2'] })
    const run = {
      tasks: [shared],
      events: [
        { taskId: shared.id, type: 'task_created', at: at('2026-10-23'), payload: { responsibleIds: ['u1'] } },
        { taskId: shared.id, type: 'task_updated', at: at('2026-10-29'),
          payload: { changes: { responsibleIds: { from: ['u1'], to: ['u1', 'u2'] } } } },
      ],
    }
    // Tuesday's initial penalty and Wednesday's daily penalty belong to the first responsible alone.
    expect(score({ ...run, to: '2026-10-28' }, 'u1')?.points).toBe(-6)
    expect(score({ ...run, to: '2026-10-28' }, 'u2')).toBeUndefined()
    // Both are responsible on Thursday and Friday. The first penalty is never repeated.
    expect(score(run, 'u1')?.points).toBe(-8)
    expect(score(run, 'u2')?.points).toBe(-2)
  })

  it.each([
    ['legacy', { responsibleId: 'u1' }, { responsibleId: { from: 'u1', to: 'u2' } }],
    ['current', { responsibleIds: ['u1'] }, { responsibleIds: { from: ['u1'], to: ['u2'] } }],
  ] as const)('keeps the overdue cap available after an author hands off a long-overdue task (%s history)', (_format, created, changes) => {
    const open = task({ authorId: 'u1', responsibleId: 'u2', dueDate: '2026-10-01' })
    const run = {
      tasks: [open],
      events: [
        { taskId: open.id, type: 'task_created', at: at('2026-09-30'), payload: created },
        { taskId: open.id, type: 'task_updated', at: at('2026-10-28'), payload: { changes } },
      ],
      from: '2026-10-01',
    }
    expect(score(run, 'u1')).toBeUndefined()
    expect(score({ ...run, to: '2026-10-27' }, 'u2')).toBeUndefined()
    expect(score(run, 'u2')?.points).toBe(-3) // Wednesday through Friday after the handoff.
    expect(score({ ...run, now: '2026-12-01', to: '2026-12-01' }, 'u2')?.points).toBe(-15)
  })

  it('done on time: +10, counted as on time', () => {
    expect(score({ tasks: [done('2026-10-30', { dueDate: '2026-10-30' })] })).toEqual({ points: 10, done: 1, doneOnTime: 1 })
  })

  it('a due time is the deadline: a minute later is late', () => {
    const base = { dueDate: '2026-10-29', dueTime: '15:00' }
    expect(score({ tasks: [done('2026-10-29', { ...base, completedAt: at('2026-10-29', '15:00') })] })?.points).toBe(10)
    // Late: +3, and it was overdue while open at 15:01: -5 that day.
    expect(score({ tasks: [done('2026-10-29', { ...base, completedAt: at('2026-10-29', '15:01') })] })).toEqual({
      points: -2,
      done: 1,
      doneOnTime: 0,
    })
  })

  it('done at least one working day early: +2 on top', () => {
    expect(score({ tasks: [done('2026-10-29', { dueDate: '2026-10-30' })] })).toEqual({ points: 12, done: 1, doneOnTime: 1 })
    // Due Monday: the last working day before it is Friday.
    expect(score({ tasks: [done('2026-10-30', { dueDate: '2026-11-02' })] })?.points).toBe(12)
  })

  it('working days are counted across a holiday (2026-11-04 is a day off)', () => {
    const week = { from: '2026-11-02', to: '2026-11-08', now: '2026-11-05' }
    // Due Thursday the 5th: the working day before it is Tuesday the 3rd, not Wednesday.
    expect(score({ ...week, tasks: [done('2026-11-03', { dueDate: '2026-11-05' })] })?.points).toBe(12)
    expect(score({ ...week, tasks: [done('2026-11-04', { dueDate: '2026-11-05' })] })?.points).toBe(10)
    expect(workdaysBetween('2026-11-03', '2026-11-05')).toBe(1)
  })

  it('done late: +3 on the completion day, the overdue day before it stays', () => {
    // Due Mon 26th (no time): overdue from Tue 27th 09:00; finished Wed 28th.
    expect(score({ tasks: [done('2026-10-28', { dueDate: '2026-10-26' })] })).toEqual({ points: -2, done: 1, doneOnTime: 0 })
  })

  it('overdue while open: -5 on the day, then -1 per working day, nothing for the weekend', () => {
    const open = task({ dueDate: '2026-10-22' }) // overdue from Fri 23rd 09:00
    expect(score({ tasks: [open], now: '2026-10-23', from: '2026-10-19', to: '2026-10-25' })?.points).toBe(-5)
    // Mon 26th, Tue 27th, Wed 28th: -1 each in the next week.
    expect(score({ tasks: [open], now: '2026-10-28' })?.points).toBe(-3)
    expect(score({ tasks: [open], now: '2026-10-28', from: '2026-10-19', to: '2026-10-25' })?.points).toBe(-5)
  })

  it('no -5 before the deadline itself, even on the due day', () => {
    // Due today at 18:00 and still open at the 16:00 top five: not overdue yet.
    const timed = task({ dueDate: '2026-10-30', dueTime: '18:00' })
    expect(score({ tasks: [timed], nowTime: '16:00' })).toBeUndefined()
    expect(score({ tasks: [timed], nowTime: '18:01' })?.points).toBe(-5)
    // Without a time: overdue from 09:00 the next working day, not from midnight.
    const dateOnly = task({ dueDate: '2026-10-29' })
    expect(score({ tasks: [dateOnly], nowTime: '08:59' })).toBeUndefined()
    expect(score({ tasks: [dateOnly], nowTime: '09:01' })?.points).toBe(-5)
  })

  it('a Friday due date without a time makes the task overdue on Monday', () => {
    const open = task({ dueDate: '2026-10-30' })
    expect(score({ tasks: [open], now: '2026-11-01' })).toBeUndefined()
    expect(score({ tasks: [open], now: '2026-11-02', from: '2026-11-02', to: '2026-11-08' })?.points).toBe(-5)
  })

  it('overdue is never below -15 in total, over all time', () => {
    const open = task({ dueDate: '2026-08-03' })
    const run = { tasks: [open], now: '2026-10-30' }
    expect(score({ ...run, from: '2026-08-01', to: '2026-10-31' })?.points).toBe(-15)
    expect(score({ ...run, from: '2026-08-04', to: '2026-08-31' })?.points).toBe(-15)
    // The cap was reached in August: October gets nothing more.
    expect(score({ ...run, from: '2026-10-01', to: '2026-10-31' })).toBeUndefined()
  })

  it('overdue stops at completion: days after it do not count', () => {
    const finished = done('2026-10-28', { dueDate: '2026-10-22' }) // overdue Fri 23rd, closed Wed 28th
    // Week of the 26th: -1 (Mon), -1 (Tue), +3 (Wed).
    expect(score({ tasks: [finished] })?.points).toBe(1)
    expect(score({ tasks: [finished], from: '2026-10-19', to: '2026-10-25' })?.points).toBe(-5)
  })

  it('cancelled tasks give 0 and stop accruing', () => {
    expect(score({ tasks: [done('2026-10-27', { dueDate: '2026-10-30', cancelled: true })] })).toBeUndefined()
    // Overdue Tue 27th (-5) before the cancellation on the same day; nothing after, nothing for the cancel itself.
    const cancelledLate = done('2026-10-27', { dueDate: '2026-10-26', cancelled: true, completedAt: at('2026-10-27', '15:00') })
    expect(score({ tasks: [cancelledLate], now: '2026-11-03' })).toEqual({ points: -5, done: 0, doneOnTime: 0 })
  })

  it('a declined task gives 0 to the decliner', () => {
    const declined = task({
      dueDate: '2026-10-20',
      declinedAt: at('2026-10-21'),
      status: 'new',
      seenAt: at('2026-10-15'),
      startedAt: at('2026-10-21'),
    })
    expect(score({ tasks: [declined], now: '2026-10-30' })).toBeUndefined()
    expect(score({ tasks: [declined], now: '2026-10-30', from: '2026-10-19', to: '2026-10-25' })).toBeUndefined()
  })

  it('reopened: -5 on the day of the event', () => {
    const reopened = task({ dueDate: '2026-11-20' })
    const events: RatingEvent[] = [{ taskId: reopened.id, type: 'task_reopened', payload: {}, at: at('2026-10-28') }]
    expect(score({ tasks: [reopened], events })?.points).toBe(-5)
    expect(score({ tasks: [reopened], events, from: '2026-11-02', to: '2026-11-08' })).toBeUndefined()
  })

  it('keeps the reopen penalty with the primary at the time of reopening', () => {
    const reopened = task({ dueDate: '2026-11-20', responsibleId: 'u3', responsibleIds: ['u3', 'u2'] })
    const run = {
      tasks: [reopened],
      events: [
        { taskId: reopened.id, type: 'task_reopened', payload: {}, at: at('2026-10-28') },
        { taskId: reopened.id, type: 'task_updated', at: at('2026-10-28', '16:00'),
          payload: { changes: { responsibleIds: { from: ['u1', 'u2'], to: ['u3', 'u2'] } } } },
      ],
    }

    expect(score(run, 'u1')?.points).toBe(-5)
    expect(score(run, 'u2')).toBeUndefined()
    expect(score(run, 'u3')).toBeUndefined()
  })

  describe('approved due date move', () => {
    const moved = task({ dueDate: '2026-11-20' })
    const request = (createdAt: string, decidedAt = '2026-10-28'): RatingDueRequest => ({
      id: 'r1',
      taskId: moved.id,
      requestedBy: 'u1',
      state: 'approved',
      createdAt: at(createdAt),
      decidedAt: at(decidedAt),
    })
    const change = (from: string): RatingEvent => ({
      taskId: moved.id,
      type: 'due_changed',
      payload: { requestId: 'r1', from: { dueDate: from, dueTime: null }, to: { dueDate: '2026-11-20', dueTime: null } },
      at: at('2026-10-28'),
    })

    it('costs -2, on the decision day', () => {
      const run = { tasks: [moved], events: [change('2026-10-30')], dueRequests: [request('2026-10-28')] }
      expect(score(run)?.points).toBe(-2)
      expect(score({ ...run, from: '2026-10-19', to: '2026-10-25' })).toBeUndefined()
    })

    it('is free (0) when asked 3+ working days before the old deadline', () => {
      // Old deadline Fri 30th: 3 working days before is Tue 27th.
      const events = [change('2026-10-30')]
      expect(score({ tasks: [moved], events, dueRequests: [request('2026-10-27', '2026-10-29')] })?.points).toBe(0)
      expect(score({ tasks: [moved], events, dueRequests: [request('2026-10-28', '2026-10-29')] })?.points).toBe(-2)
    })

    it('rejected requests give nothing', () => {
      const rejected = { ...request('2026-10-27'), state: 'rejected' as const }
      expect(score({ tasks: [moved], dueRequests: [rejected] })).toBeUndefined()
    })
  })

  describe('late accept', () => {
    it('-1 when started more than one working day after it was seen, dated on the start day', () => {
      const t = task({ seenAt: at('2026-10-26'), startedAt: at('2026-10-28') })
      expect(score({ tasks: [t] })?.points).toBe(-1)
      expect(score({ tasks: [t], from: '2026-10-19', to: '2026-10-25' })).toBeUndefined()
    })

    it.each([
      ['legacy', { responsibleId: 'u1' }, { responsibleId: { from: 'u1', to: 'u3' } }, ['u3']],
      ['team', { responsibleIds: ['u1', 'u2'] }, { responsibleIds: { from: ['u1', 'u2'], to: ['u3', 'u2'] } }, ['u3', 'u2']],
    ] as const)('keeps the penalty with the primary when work started (%s history)', (_format, created, changes, current) => {
      const t = task({
        dueDate: '2026-11-20', responsibleId: 'u3', responsibleIds: [...current],
        seenAt: at('2026-10-26'), startedAt: at('2026-10-28'),
      })
      const run = {
        tasks: [t],
        events: [
          { taskId: t.id, type: 'task_created', at: at('2026-10-23'), payload: created },
          { taskId: t.id, type: 'task_updated', at: at('2026-10-28', '16:00'), payload: { changes } },
        ],
      }

      expect(score(run, 'u1')?.points).toBe(-1)
      expect(score(run, 'u2')).toBeUndefined()
      expect(score(run, 'u3')).toBeUndefined()
    })

    it('one working day is fine, also across a weekend', () => {
      expect(score({ tasks: [task({ seenAt: at('2026-10-26'), startedAt: at('2026-10-27') })] })).toBeUndefined()
      expect(score({ tasks: [task({ seenAt: at('2026-10-23'), startedAt: at('2026-10-26') })] })).toBeUndefined()
    })

    it('a holiday is not a working day', () => {
      const t = task({ seenAt: at('2026-11-03'), startedAt: at('2026-11-05'), dueDate: '2026-11-20' })
      expect(score({ tasks: [t], from: '2026-11-02', to: '2026-11-08', now: '2026-11-06' })).toBeUndefined()
    })
  })

  it('period boundaries: Moscow midnight decides, first and last day belong to the period', () => {
    const lateEvening = done('2026-10-25', { dueDate: '2026-11-20', completedAt: at('2026-10-25', '23:59') })
    const midnight = done('2026-10-26', { dueDate: '2026-11-20', completedAt: at('2026-10-26', '00:00') })
    const lastDay = done('2026-11-01', { dueDate: '2026-11-20', completedAt: at('2026-11-01', '23:59') })
    expect(score({ tasks: [lateEvening] })).toBeUndefined()
    expect(score({ tasks: [midnight] })?.done).toBe(1)
    expect(score({ tasks: [lastDay] })?.done).toBe(1)
    expect(score({ tasks: [lastDay], from: '2026-11-02', to: '2026-11-08' })).toBeUndefined()
  })

  it('points go to the responsible, each person separately', () => {
    const calc = calculateRating({
      tasks: [done('2026-10-30', { responsibleId: 'a' }), done('2026-10-30', { responsibleId: 'b', dueDate: '2026-10-28' })],
      events: [],
      dueRequests: [],
      from: '2026-10-26',
      to: '2026-11-01',
      now: at('2026-10-30'),
    })
    expect(calc.get('a')?.points).toBe(10)
    // Overdue Thu 29th (-5), finished Fri 30th late (+3).
    expect(calc.get('b')?.points).toBe(-2)
  })

  describe('ranking', () => {
    const people = [
      { id: 'a', lastName: 'Яковлев' },
      { id: 'b', lastName: 'Абрамов' },
      { id: 'c', lastName: 'Орлов' },
      { id: 'd', lastName: 'Нет' },
    ]

    it('sorts by points, then done on time; places do not repeat; the rest are noTasks', () => {
      const scores = new Map([
        ['a', { points: 10, done: 1, doneOnTime: 1 }],
        ['b', { points: 10, done: 2, doneOnTime: 2 }],
        ['c', { points: 12, done: 1, doneOnTime: 1 }],
      ])
      const { rows, noTasks } = rankRating(scores, people)
      expect(rows.map((r) => [r.userId, r.place])).toEqual([['c', 1], ['b', 2], ['a', 3]])
      expect(noTasks).toEqual(['d'])
    })

    it('ties go down to the last name', () => {
      const same = { points: 5, done: 1, doneOnTime: 1 }
      const { rows } = rankRating(new Map([['a', same], ['b', same], ['c', same]]), people)
      expect(rows.map((r) => r.userId)).toEqual(['b', 'c', 'a'])
    })
  })

  it('weeks, months and the last working day of a week', () => {
    expect(weekBounds('2026-10-28')).toEqual({ from: '2026-10-26', to: '2026-10-30', end: '2026-11-01' })
    expect(weekBounds('2026-11-01').from).toBe('2026-10-26')
    expect(monthBounds('2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(monthBounds('2026-12-05').to).toBe('2026-12-31')
    expect(lastWorkdayOfWeek('2026-10-28')).toBe('2026-10-30')
    // 2026-12-31 (Thursday) and 2027-01-01 are days off: the week's last working day is Wednesday.
    expect(lastWorkdayOfWeek('2026-12-31')).toBe('2026-12-30')
  })
})
