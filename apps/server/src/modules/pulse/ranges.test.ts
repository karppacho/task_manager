import { calculatePulse, calculatePulseForPeriod, type PulseEvent, type PulseTask } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'

const now = new Date('2026-11-12T12:00:00Z')
const task = (id: string, extra: Partial<PulseTask> = {}): PulseTask => ({ id, responsibleId: 'person', status: 'done', priority: 'medium', dueDate: '2026-11-15', dueTime: null, createdAt: '2026-10-30T07:00:00Z', declinedAt: null, ...extra })
const event = (taskId: string, type: string, at: string, payload: Record<string, unknown> = {}, id = type): PulseEvent => ({ taskId, type, at, payload, id, actorId: 'person' })

describe('range pulse preserves facts, review intervals and current load', () => {
  const tasks = [task('accepted'), task('pending', { status: 'review' }), task('open', { status: 'in_progress' })]
  const events = [
    event('accepted', 'task_submitted', '2026-10-30T10:00:00Z', {}, 's1'),
    event('accepted', 'task_completed', '2026-11-10T10:00:00Z', { submissionEventId: 's1' }, 'c1'),
  ]
  it.each([
    ['week', '2026-10-30', '2026-10-26', '2026-11-01'],
    ['month', '2026-10-30', '2026-10-01', '2026-10-31'],
  ] as const)('uses the same %s accepted facts and current counters', (period, at, from, to) => {
    const legacy = calculatePulse({ tasks, events, period, at, now, userIds: ['person'] })[0]!
    const range = calculatePulseForPeriod({ tasks, events, selection: { kind: 'range', from, to }, now, userIds: ['person'] }).people[0]!
    expect(range.period).toEqual(legacy.period)
    expect(range.load).toEqual(legacy.load)
    expect(range.now).toEqual({ ...legacy.now, review: 1 })
    expect(range.last30).toEqual(legacy.last30)
    expect(range.period).toMatchObject({ done: 1, doneOnTime: 1, avgCompletionMinutes: 180 })
    expect(legacy.now).not.toHaveProperty('review')
  })
  it('handles partial weeks, months and years as one fact window; submission and acceptance can cross it', () => {
    for (const selection of [
      { kind: 'range' as const, from: '2026-10-30', to: '2026-10-30' },
      { kind: 'range' as const, from: '2026-01-01', to: '2026-12-31' }, { kind: 'all' as const },
    ]) {
      const result = calculatePulseForPeriod({ tasks, events, selection, now, userIds: ['person'] })
      expect(result.people[0]!.period.done).toBe(1)
      expect(result.people[0]!.load.open).toBe(1)
    }
    expect(calculatePulseForPeriod({ tasks, events, selection: { kind: 'range', from: '2026-11-01', to: '2026-11-30' }, now }).people[0]!.period.done).toBe(0)
  })
  it('does not expose hidden-branch history through all-time metadata', () => {
    const result = calculatePulseForPeriod({ tasks: [...tasks, task('hidden', { responsibleId: 'hidden', createdAt: '2010-01-01T00:00:00Z' })], events, selection: { kind: 'all' }, now, userIds: ['person'] })
    expect(result.from).toBe('2026-10-30')
    expect(result.people.map((person) => person.userId)).toEqual(['person'])
  })
  it('retains repeated-return/review reconstruction without summing weekly averages', () => {
    const history = [
      event('accepted', 'task_submitted', '2026-10-30T08:00:00Z', { reviewRequired: true }, 's1'),
      event('accepted', 'task_returned', '2026-11-02T08:00:00Z', { submissionEventId: 's1' }, 'r1'),
      event('accepted', 'task_submitted', '2026-11-02T09:00:00Z', { reviewRequired: true }, 's2'),
      event('accepted', 'task_returned', '2026-11-03T09:00:00Z', { submissionEventId: 's2' }, 'r2'),
      event('accepted', 'task_submitted', '2026-11-03T10:00:00Z', { reviewRequired: true }, 's3'),
      event('accepted', 'task_completed', '2026-11-10T10:00:00Z', { submissionEventId: 's3' }, 'c'),
    ]
    const figures = calculatePulseForPeriod({ tasks: [tasks[0]!], events: history, selection: { kind: 'range', from: '2026-10-30', to: '2026-11-30' }, now }).people[0]!
    expect(figures.period).toMatchObject({ done: 1, reopened: 2, avgCompletionMinutes: 180 })
  })
})
