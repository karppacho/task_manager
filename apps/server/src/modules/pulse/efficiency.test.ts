import { describe, expect, it } from 'vitest'
import { efficiencyBand } from '@task-manager/shared/model'
import { calculateEfficiency, type EfficiencyEvent, type EfficiencyTask } from './efficiency'

const now = new Date('2026-12-11T09:00:00+03:00')
const event = (taskId: string, type: string, at: string, payload: Record<string, unknown> = {}, id = `${taskId}:${type}:${at}`): EfficiencyEvent =>
  ({ taskId, type, at: new Date(at), payload, id })
const task = (id: string, extra?: Partial<EfficiencyTask>): EfficiencyTask => ({
  id, status: 'done', authorId: 'manager', responsibleIds: ['worker'], dueDate: '2026-12-04',
  dueTime: '16:00', cancelled: false, declinedAt: null, ...extra,
})
const submitted = (taskId: string, at: string, payload: Record<string, unknown> = {}, id?: string) =>
  event(taskId, 'task_submitted', at, { reviewRequired: true, responsibleIds: ['worker'], ...payload }, id)
const accepted = (submission: EfficiencyEvent, at: string) =>
  event(submission.taskId, 'task_completed', at, { submissionEventId: submission.id })

describe('employee efficiency', () => {
  it('uses the accepted submission date, three disjoint outcomes, and a separate open overdue count', () => {
    const first = submitted('first', '2026-12-04T16:00:00+03:00')
    const attempt = submitted('reworked', '2026-12-03T13:00:00+03:00')
    const returned = event('reworked', 'task_returned', '2026-12-03T14:00:00+03:00', { submissionEventId: attempt.id })
    const second = submitted('reworked', '2026-12-04T15:00:00+03:00')
    const late = submitted('late', '2026-12-04T16:00:00.001+03:00')
    const afterReview = '2026-12-07T10:00:00+03:00'
    const summary = calculateEfficiency([
      task('first'), task('reworked'), task('late'), task('open', { status: 'in_progress' }),
      task('awaiting', { status: 'review' }),
      task('date-only', { dueTime: null }),
    ], [first, accepted(first, afterReview), attempt, returned, second, accepted(second, afterReview), late,
      accepted(late, afterReview), submitted('awaiting', '2026-12-04T12:00:00+03:00'),
      submitted('date-only', '2026-12-05T09:00:00.001+03:00'),
      accepted(submitted('date-only', '2026-12-05T09:00:00.001+03:00'), afterReview),
    ], ['worker', 'empty'], now)
    expect(summary).toEqual({ from: '2026-11-12', to: '2026-12-11', people: [
      { userId: 'worker', percent: 25, accepted: 4, firstOnTime: 1, reworkedOnTime: 1, late: 2, overdue: 1 },
      { userId: 'empty', percent: null, accepted: 0, firstOnTime: 0, reworkedOnTime: 0, late: 0, overdue: 0 },
    ] })
  })

  it('matches Pulse and rating through 09:00 Moscow for a deadline without a time', () => {
    const result = submitted('morning', '2026-12-05T09:00:00+03:00')
    const events = [result, accepted(result, '2026-12-07T10:00:00+03:00')]
    expect(calculateEfficiency([task('morning', { dueTime: null })], events, ['worker'], now).people[0])
      .toMatchObject({ percent: 100, firstOnTime: 1, late: 0 })
  })

  it('does not charge a new responsible for a previous employee’s attempt on the same task', () => {
    const first = submitted('handover', '2026-12-01T10:00:00+03:00', { responsibleIds: ['worker'] })
    const second = submitted('handover', '2026-12-03T10:00:00+03:00', { responsibleIds: ['worker', 'new'] })
    const history = [first, event('handover', 'task_returned', '2026-12-02T10:00:00+03:00', { submissionEventId: first.id }),
      second, accepted(second, '2026-12-06T16:00:00+03:00')]
    const result = calculateEfficiency([task('handover')], history, ['worker', 'new'], now)
    expect(result.people[0]).toMatchObject({ percent: 0, reworkedOnTime: 1 })
    expect(result.people[1]).toMatchObject({ percent: 100, firstOnTime: 1 })
  })

  it('uses the recorded deadline, not a pending request, a later approved change, or the current deadline', () => {
    const early = submitted('early', '2026-12-05T15:00:00+03:00', { dueDate: '2026-12-05', dueTime: '16:00' })
    const late = submitted('late', '2026-12-04T17:00:00+03:00')
    const due = (dueDate: string, dueTime = '16:00') => ({ dueDate, dueTime })
    const events = [
      event('early', 'task_created', '2026-12-01T10:00:00+03:00', due('2026-12-04')),
      event('early', 'due_changed', '2026-12-02T10:00:00+03:00', { from: due('2026-12-04'), to: due('2026-12-05') }),
      event('late', 'due_change_requested', '2026-12-04T10:00:00+03:00', { to: due('2026-12-08') }),
      late, early, accepted(early, '2026-12-05T16:30:00+03:00'),
      event('late', 'due_changed', '2026-12-05T17:00:00+03:00', { from: due('2026-12-04'), to: due('2026-12-08') }),
      accepted(late, '2026-12-08T10:00:00+03:00'),
    ]
    expect(calculateEfficiency([task('early'), task('late', { dueDate: '2026-12-08' })], events, ['worker'], now).people[0])
      .toMatchObject({ percent: 50, firstOnTime: 1, late: 1 })
  })

  it('uses historical co-responsibles (not the decision/current team), excludes the author only for themselves, and ignores replays', () => {
    const moved = submitted('shared', '2026-12-04T12:00:00+03:00', { responsibleIds: undefined })
    const decision = accepted(moved, '2026-12-05T12:00:00+03:00')
    decision.payload.responsibleIds = ['current']
    const events = [
      event('shared', 'task_created', '2026-12-01T12:00:00+03:00', {
        responsibleIds: ['manager', 'worker', 'other', 'other'], observerIds: ['observer'], dueDate: '2026-12-05', dueTime: null,
      }),
      moved, decision,
      event('shared', 'task_updated', '2026-12-05T12:01:00+03:00', {
        changes: { responsibleIds: { from: ['manager', 'worker', 'other'], to: ['current'] } },
      }),
      { ...decision, at: new Date('2026-12-07T12:00:00+03:00'), id: 'replay' },
    ]
    const { people } = calculateEfficiency([task('shared', { responsibleIds: ['current'] })], events, ['worker', 'other', 'manager', 'current', 'observer'], now)
    expect(people.map(person => [person.userId, person.percent, person.accepted])).toEqual([
      ['worker', 100, 1], ['other', 100, 1], ['manager', null, 0], ['current', null, 0], ['observer', null, 0],
    ])
  })

  it('counts only the standing completion, rejects unprovable legacy tasks, and uses the Moscow window boundary', () => {
    const boundary = submitted('edge', '2026-11-11T21:00:00.000Z')
    const outside = submitted('outside', '2026-11-11T20:59:59.999Z')
    const first = submitted('reopened', '2026-11-29T10:00:00+03:00')
    const final = submitted('reopened', '2026-12-02T10:00:00+03:00')
    const old = event('old', 'task_completed', '2026-12-02T12:00:00+03:00')
    const cancelled = submitted('cancelled', '2026-12-02T10:00:00+03:00')
    const decisionAt = '2026-12-07T10:00:00+03:00'
    const events = [outside, boundary, first, accepted(first, '2026-11-29T11:00:00+03:00'),
      event('reopened', 'task_reopened', '2026-12-01T10:00:00+03:00'), final, cancelled, old,
      accepted(boundary, decisionAt), accepted(outside, decisionAt), accepted(final, decisionAt), accepted(cancelled, decisionAt),
    ]
    const cases = [task('edge'), task('outside'), task('reopened'), task('old'), task('cancelled', { cancelled: true })]
    expect(calculateEfficiency(cases, events, ['worker'], now).people[0])
      .toMatchObject({ percent: 50, accepted: 2, firstOnTime: 1, reworkedOnTime: 1, late: 0 })
    expect(calculateEfficiency(cases.map(row => row.id === 'reopened' ? { ...row, status: 'in_progress' } : row),
      events.filter(row => row !== final), ['worker'], now).people[0])
      .toMatchObject({ percent: 100, accepted: 1, overdue: 1 })
  })

  it.each([[null, 'empty'], [0, 'red'], [64, 'red'], [65, 'yellow'], [84, 'yellow'], [85, 'green'], [100, 'green']] as const)
    ('maps %s to the %s ring band', (value, band) => expect(efficiencyBand(value)).toBe(band))
})
