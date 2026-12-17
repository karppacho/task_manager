import { describe, expect, it } from 'vitest'
import { calculateRating, type RatingEvent, type RatingTask } from './calc'

const at = (day: string, time = '12:00') => new Date(`${day}T${time}:00+03:00`)
const task = (patch: Partial<RatingTask> = {}): RatingTask => ({
  id: 't', authorId: 'author', responsibleId: 'r', status: 'review', cancelled: false, dueDate: '2026-10-19', dueTime: '18:00',
  completedAt: null, seenAt: null, startedAt: null, declinedAt: null, ...patch,
})
const event = (id: string, type: string, day: string, time: string, payload: Record<string, unknown> = {}): RatingEvent =>
  ({ id, taskId: 't', type, at: at(day, time), payload })
const submitted = (id = 's1', day = '2026-10-19', time = '17:00', reviewRequired = true) =>
  event(id, 'task_submitted', day, time, { reviewRequired })
const returned = (id = 'r1', submissionEventId = 's1', day = '2026-10-22', time = '12:00') =>
  event(id, 'task_returned', day, time, { submissionEventId })
const completed = (submissionEventId = 's1', day = '2026-10-26') => event('c', 'task_completed', day, '12:00', { submissionEventId })
const run = (row: RatingTask, events: RatingEvent[], from = '2026-10-19', to = '2026-11-30', now = at('2026-11-11')) =>
  calculateRating({ tasks: [row], events, dueRequests: [], from, to, now }).get('r')

describe('manager credit for an accepted submission', () => {
  const done = task({ status: 'done', completedAt: at('2026-10-26') })
  const saved = (day = '2026-10-19', time = '17:00', dueTime: string | null = '18:00') =>
    event('s1', 'task_submitted', day, time, {
      reviewRequired: true, dueDate: '2026-10-19', dueTime, ratingManagerIds: ['author', 'author'],
    })
  const score = (events: RatingEvent[], row = done, from = '2026-10-19', to = '2026-10-25') =>
    calculateRating({ tasks: [row], events, dueRequests: [], from, to, now: at('2026-10-30') }).get('author')
  const bonus = { points: 1, done: 0, doneOnTime: 0 }

  it('credits the manager once on the submission date, including the exact deadline, without a personal completion', () => {
    const history = [saved('2026-10-19', '18:00'), completed(), { ...completed(), id: 'replay' }]
    expect(score(history)).toEqual(bonus)
    expect(score(history, done, '2026-10-26', '2026-10-30')).toBeUndefined()
    expect(score(history, { ...done, status: 'in_progress', completedAt: null })).toBeUndefined()
    expect(score(history, { ...done, cancelled: true })).toBeUndefined()
    expect(score(history.slice(0, 1), task())).toBeUndefined()
  })

  it('uses the agreed deadline at submission, including the rating grace period for date-only tasks', () => {
    expect(score([saved('2026-10-19', '18:01'), completed()], { ...done, dueDate: '2026-10-27' })).toBeUndefined()
    expect(score([saved('2026-10-20', '09:00', null), completed()])).toEqual(bonus)
    expect(score([saved('2026-10-20', '09:01', null), completed()])).toBeUndefined()
  })

  it('uses only the accepted attempt and never guesses a historical manager', () => {
    const previous = { ...saved('2026-10-19', '12:00'), id: 'old', payload: { reviewRequired: true, ratingManagerIds: ['former'] } }
    const history = [previous, returned('return', 'old', '2026-10-19', '13:00'), saved(), completed()]
    expect(score(history)).toEqual(bonus)
    expect(score([saved(), returned()], task({ status: 'in_progress' }))).toBeUndefined()
    expect(score([submitted(), completed()])).toBeUndefined()
    expect(score([saved(), completed('missing')])).toBeUndefined()
  })
})

describe('rating with review pauses and accepted submission dates', () => {
  it('credits the author once for an accepted late submission and waives overdue days before submission', () => {
    const row = task({ authorId: 'r', responsibleId: 'other', responsibleIds: ['other', 'r'], status: 'done', completedAt: at('2026-10-26') })
    const history = [submitted('s1', '2026-10-22'), completed()]
    expect(run(row, history, '2026-10-19', '2026-10-21')).toBeUndefined()
    expect(run(row, history, '2026-10-22', '2026-10-25')).toEqual({ points: 2, done: 1, doneOnTime: 0 })
    expect(run(row, history, '2026-10-26', '2026-11-01')).toBeUndefined()
  })

  it('awards nothing for timely submission still under review through the deadline and week boundary', () => {
    expect(run(task(), [submitted()])).toBeUndefined()
  })

  it('backdates points and timeliness to submission only after actual acceptance', () => {
    const row = task({ status: 'done', completedAt: at('2026-10-26') })
    const history = [submitted(), completed()]
    expect(run(row, history, '2026-10-19', '2026-10-25')).toEqual({ points: 10, done: 1, doneOnTime: 1 })
    expect(run(row, history, '2026-10-26', '2026-11-01')).toBeUndefined()
  })

  it.each(['task_completed', 'task_returned', 'task_cancelled'])('ignores a replayed %s decision after acceptance without losing submission date or score', (type) => {
    const accepted = completed()
    const repeated = { ...accepted, id: 'repeated-decision', type, at: at('2026-10-27') }
    const row = task({ status: 'done', completedAt: at('2026-10-26') })
    const original = [submitted(), accepted]
    const replayed = [...original, repeated]
    expect(run(row, replayed, '2026-10-19', '2026-10-25')).toEqual({ points: 10, done: 1, doneOnTime: 1 })
    expect(run(row, replayed)).toEqual(run(row, original))
    expect(run(row, replayed, '2026-10-26', '2026-11-01')).toBeUndefined()
  })

  it('keeps the pre-submission overdue penalty while long review adds no working days', () => {
    expect(run(task(), [submitted('s1', '2026-10-19', '19:00')])).toEqual({ points: -5, done: 0, doneOnTime: 0 })
  })

  it('resumes immediately on return and final submission remains late against the nominal deadline', () => {
    const history = [submitted(), returned(), submitted('s2', '2026-10-22', '14:00'), completed('s2')]
    expect(run(task({ status: 'done', completedAt: at('2026-10-26') }), history)).toEqual({ points: -7, done: 1, doneOnTime: 0 })
    expect(run(task({ status: 'in_progress' }), history.slice(0, 2), '2026-10-22', '2026-10-22', at('2026-10-22', '12:01'))?.points).toBe(-10)
  })

  it('only charges a further working day if overdue work remains active at its end (or now today)', () => {
    const history = [submitted('s1', '2026-10-19', '19:00'), returned('r1', 's1', '2026-10-22', '23:59'), submitted('s2', '2026-10-23', '00:01')]
    expect(run(task(), history)?.points).toBe(-11) // initial Monday -5, return -5, Thursday end -1.
    const beforeMidnight = [history[0]!, history[1]!, submitted('s2', '2026-10-22', '23:59')]
    expect(run(task(), beforeMidnight)?.points).toBe(-10)
  })

  it('deduplicates real return events and caps only overdue, separately from repeated returns', () => {
    const firstReturn = returned()
    const history = [submitted('s1', '2026-10-19', '19:00'), firstReturn, { ...firstReturn }, { ...firstReturn, id: 'replayed-decision' },
      submitted('s2', '2026-10-23', '10:00'), returned('r2', 's2', '2026-10-26', '10:00')]
    expect(run(task({ status: 'in_progress' }), history)?.points).toBe(-25) // overdue cap -15 and two genuine returns -10.
  })

  it('cancellation during review preserves earned overdue but creates no completion or waiting penalty', () => {
    const history = [submitted('s1', '2026-10-19', '19:00'), event('x', 'task_cancelled', '2026-10-26', '12:00', { submissionEventId: 's1' })]
    expect(run(task({ status: 'done', cancelled: true, completedAt: at('2026-10-26') }), history)).toEqual({ points: -5, done: 0, doneOnTime: 0 })
  })

  it('rolls an earned weekend initial penalty to the next working day, even if that day is in review', () => {
    const row = task({ dueDate: '2026-10-23', dueTime: null })
    const history = [submitted('s1', '2026-10-24', '10:00')]
    expect(run(row, history, '2026-10-19', '2026-10-25', at('2026-10-25'))).toBeUndefined()
    expect(run(row, history, '2026-10-26', '2026-11-01')?.points).toBe(-5)
  })

  it('a weekend return starts the initial penalty on Monday; a Monday resubmission adds no daily increment', () => {
    const history = [submitted('s1', '2026-10-23', '17:00'), returned('r1', 's1', '2026-10-24', '11:00'), submitted('s2', '2026-10-26', '10:00')]
    expect(run(task({ dueDate: '2026-10-23', dueTime: '18:00' }), history)?.points).toBe(-10)
  })

  it('uses the Moscow production calendar after a return on the November holiday', () => {
    const history = [submitted('s1', '2026-11-03', '19:00'), returned('r1', 's1', '2026-11-04'),
      submitted('s2', '2026-11-06', '14:00'), completed('s2', '2026-11-09')]
    expect(run(task({ dueDate: '2026-11-03', status: 'done', completedAt: at('2026-11-09') }), history)).toEqual({ points: -8, done: 1, doneOnTime: 0 })
  })

  it('counts self-completion by submission, while legacy done without submission keeps completedAt', () => {
    const row = task({ authorId: 'r', status: 'done', completedAt: at('2026-10-26') })
    expect(run(row, [submitted('s1', '2026-10-19', '17:00', false), completed()])).toEqual({ points: 2, done: 1, doneOnTime: 1 })
    expect(run(row, [])).toEqual({ points: 2, done: 1, doneOnTime: 0 })
  })

  it('keeps legacy task.completedAt at the exact deadline even if its event was recorded milliseconds later', () => {
    const row = task({ status: 'done', completedAt: at('2026-10-19', '18:00') })
    const legacy = { ...event('legacy', 'task_completed', '2026-10-19', '18:00'), at: new Date(row.completedAt!.getTime() + 10) }
    expect(run(row, [legacy])).toEqual({ points: 10, done: 1, doneOnTime: 1 })
  })

  it.each([
    ['2026-10-25', '2026-10-19', '2026-10-25', '2026-10-26', '2026-11-01'],
    ['2026-10-31', '2026-10-01', '2026-10-31', '2026-11-01', '2026-11-30'],
  ])('keeps legacy completion before Moscow midnight on %s in its original period', (day, from, to, nextFrom, nextTo) => {
    const completedAt = new Date(`${day}T23:59:59.999+03:00`)
    const row = task({ status: 'done', dueDate: '2099-02-03', completedAt })
    const legacy = { ...event('legacy', 'task_completed', day, '23:59'), at: new Date(completedAt.getTime() + 1) }
    expect(run(row, [legacy], from, to)).toEqual({ points: 12, done: 1, doneOnTime: 1 })
    expect(run(row, [legacy], nextFrom, nextTo)).toBeUndefined()
  })

  it('never falls back to a stale submission from a cancelled cycle for a later legacy completion', () => {
    const history = [submitted(), event('cancel', 'task_cancelled', '2026-10-20', '12:00', { submissionEventId: 's1' }),
      event('reopen', 'task_reopened', '2026-10-21', '12:00'),
      event('legacy', 'task_completed', '2026-10-26', '12:00')]
    const row = task({ status: 'done', dueDate: '2099-02-03', completedAt: at('2026-10-26'), lastSubmittedAt: at('2026-10-19', '17:00') })
    expect(run(row, history, '2026-10-26', '2026-11-01')).toEqual({ points: 12, done: 1, doneOnTime: 1 })
    expect(run(row, history, '2026-10-19', '2026-10-25')).toEqual({ points: -5, done: 0, doneOnTime: 0 })
    expect(run(row, [], '2026-10-26', '2026-11-01')).toEqual({ points: 12, done: 1, doneOnTime: 1 })
  })

  it('uses a later legacy completion rather than the prior accepted submission in mixed history', () => {
    const accepted = completed('s1', '2026-10-20')
    const legacyCompletedAt = at('2026-10-26', '18:00')
    const history = [submitted(), accepted, { ...accepted, id: 'repeated-accept' }, event('reopen', 'task_reopened', '2026-10-22', '12:00'),
      { ...event('legacy', 'task_completed', '2026-10-26', '18:00'), at: new Date(legacyCompletedAt.getTime() + 10) }]
    const row = task({ status: 'done', dueDate: '2026-10-26', completedAt: legacyCompletedAt, lastSubmittedAt: at('2026-10-19', '17:00') })
    expect(run(row, history, '2026-10-26', '2026-11-01')).toEqual({ points: 10, done: 1, doneOnTime: 1 })
    expect(run(row, history, '2026-10-19', '2026-10-25')).toEqual({ points: -5, done: 0, doneOnTime: 0 })
  })

  it('excludes a proven accepted-done interval before reopening, without resetting overdue earned earlier', () => {
    const history = [submitted('s1', '2026-10-19', '19:00'), completed('s1', '2026-10-20'),
      event('reopen', 'task_reopened', '2026-11-09', '12:00'), submitted('s2', '2026-11-09', '14:00'),
      { ...completed('s2', '2026-11-10'), id: 'c2' }]
    const result = run(task({ status: 'done', completedAt: at('2026-11-10') }), history)
    expect(result).toEqual({ points: -7, done: 1, doneOnTime: 0 }) // -5 initial, -5 reopen, +3 final; no days while done.
  })

  it('leaves a legacy completion gap untouched before the first new linked submission', () => {
    const history = [event('legacy', 'task_completed', '2026-10-19', '19:00'),
      event('reopen', 'task_reopened', '2026-11-09', '12:00'), submitted('s1', '2026-11-09', '14:00'), completed('s1', '2026-11-10')]
    expect(run(task({ status: 'done', completedAt: at('2026-11-10') }), history)).toEqual({ points: -17, done: 1, doneOnTime: 0 })
  })
})
