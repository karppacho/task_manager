import { describe, expect, it } from 'vitest'
import { calculatePulse, type PulseEvent, type PulseTask } from './pulse'
import { busyCounts } from './workload'

const at = (day: string, time = '12:00') => `${day}T${time}:00+03:00`
const row = (patch: Partial<PulseTask> = {}): PulseTask => ({ id: 't', responsibleId: 'r', status: 'review', priority: 'hot',
  dueDate: '2026-10-19', dueTime: '18:00', declinedAt: null, createdAt: at('2026-10-19', '09:00'), ...patch })
const event = (id: string, type: string, day: string, time: string, payload: Record<string, unknown> = {}, actorId = 'r'): PulseEvent =>
  ({ id, taskId: 't', actorId, type, at: at(day, time), payload })
const submitted = (id = 's1', day = '2026-10-19', time = '17:00', reviewRequired = true) =>
  event(id, 'task_submitted', day, time, { reviewRequired })
const returned = (id = 'r1', submissionEventId = 's1', day = '2026-10-22') =>
  event(id, 'task_returned', day, '12:00', { submissionEventId }, 'author')
const complete = (submissionEventId = 's1') => event('c', 'task_completed', '2026-10-26', '12:00', { submissionEventId }, 'author')
const run = (task: PulseTask, events: PulseEvent[], day = '2026-10-22', userIds = ['r']) =>
  calculatePulse({ tasks: [task], events, at: day, period: 'week', now: new Date(at('2026-10-27')), userIds })

describe('Pulse with accepted submissions and review pauses', () => {
  it('review is no active load, waiting, work or overdue; submission without a start is the reaction', () => {
    const task = row()
    const [person] = run(task, [submitted()])
    expect(person!.now).toEqual({ inWork: 0, waiting: 0, overdue: 0 })
    expect(person!.load).toEqual({ score: 0, level: 'free', open: 0 })
    expect(person!.period).toMatchObject({ done: 0, reactions: 1, avgReactionMinutes: 480, avgCompletionMinutes: null })
    expect(busyCounts([task], new Date(at('2026-10-27')))).toEqual(new Map())
  })

  it('acceptance adds a completion to the submission week, weeks chart and last30 only', () => {
    const history = [submitted(), complete()]
    const [person] = run(row({ status: 'done' }), history)
    expect(person!.period).toMatchObject({ done: 1, doneOnTime: 1, avgCompletionMinutes: 480 })
    expect(person!.weeks.at(-1)).toMatchObject({ from: '2026-10-19', done: 1, doneOnTime: 1 })
    expect(person!.last30).toEqual({ done: 1, doneOnTime: 1 })
    expect(run(row({ status: 'done' }), history, '2026-10-26')[0]!.period.done).toBe(0)
  })

  it('uses the last submission and excludes earlier review waits from completion duration', () => {
    const history = [submitted(), returned(), submitted('s2', '2026-10-22', '14:00'), complete('s2')]
    expect(run(row({ status: 'done' }), history)[0]!.period).toMatchObject({
      done: 1, doneOnTime: 0, avgCompletionMinutes: 600, reopened: 1, reactions: 1, avgReactionMinutes: 480,
    })
  })

  it('deduplicates event replay and extra decisions for the same submission', () => {
    const firstReturn = returned()
    const completion = complete('s2')
    const history = [submitted(), firstReturn, { ...firstReturn }, { ...firstReturn, id: 'repeated-return' },
      submitted('s2', '2026-10-22', '14:00'), completion, { ...completion }, { ...completion, id: 'repeated-accept' }]
    expect(run(row({ status: 'done' }), history)[0]!.period).toMatchObject({ done: 1, reopened: 1, avgCompletionMinutes: 600 })
  })

  it('uses responsible and nominal deadline at submission even after later handover and due change', () => {
    const history = [submitted(), complete(),
      event('u', 'task_updated', '2026-10-26', '13:00', { changes: { responsibleId: { from: 'r', to: 'next' } } }, 'author'),
      event('d', 'due_changed', '2026-10-26', '14:00', { from: { dueDate: '2026-10-19', dueTime: '18:00' }, to: { dueDate: '2026-10-16', dueTime: null } }, 'author')]
    const people = run(row({ status: 'done', responsibleId: 'next', dueDate: '2026-10-16', dueTime: null }), history, '2026-10-22', ['r', 'next', 'coexecutor'])
    expect(people[0]!.period).toMatchObject({ done: 1, doneOnTime: 1, avgCompletionMinutes: 480 })
    expect(people[1]!.period.done).toBe(0)
    expect(people[2]!.period.done).toBe(0)
  })

  it('keeps full review history beyond 100 newer events and cancellation never counts as completion', () => {
    const filler = Array.from({ length: 120 }, (_, i) => event(`f${i}`, 'task_updated', '2026-10-23', '12:00'))
    const history = [submitted(), returned(), submitted('s2', '2026-10-22', '14:00'), ...filler, complete('s2')]
    expect(run(row({ status: 'done' }), history)[0]!.period).toMatchObject({ done: 1, avgCompletionMinutes: 600, reopened: 1 })
    expect(run(row({ status: 'done' }), [submitted(), event('x', 'task_cancelled', '2026-10-26', '12:00', { submissionEventId: 's1' }, 'author')])[0]!.period.done).toBe(0)
  })

  it('preserves historical legacy completions and self-completion uses submission without pausing', () => {
    const legacy = event('legacy', 'task_completed', '2026-10-19', '17:00')
    const history = [legacy, event('reopen', 'task_reopened', '2026-10-20', '12:00'), submitted('s2', '2026-10-22', '14:00', false), complete('s2')]
    const [person] = run(row({ status: 'done' }), history)
    expect(person!.period).toMatchObject({ done: 2, doneOnTime: 1, reopened: 1, avgCompletionMinutes: 2550 }) // (8h + 77h)/2.
  })
})
