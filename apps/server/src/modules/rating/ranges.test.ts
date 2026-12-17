import { describe, expect, it, vi } from 'vitest'
import { loadRating, loadRatingForPeriod } from './service'
import type { Conn } from '../tasks/repository'

const NOW = new Date('2026-11-12T12:00:00Z')
const makeTask = (id: string, extra: object = {}) => ({ id, authorId: 'author', responsibleId: 'person', status: 'done', cancelled: false, dueDate: '2026-11-12', dueTime: null, completedAt: '2026-11-10T10:00:00Z', lastSubmittedAt: null, seenAt: null, startedAt: null, declinedAt: null, createdAt: '2026-10-01T10:00:00Z', ...extra })
function connection(tasks: ReturnType<typeof makeTask>[], events: object[] = []) {
  return { execute: vi.fn().mockResolvedValue({ rows: [{ tasks, events, requests: [], people: [{ id: 'person', firstName: 'Иван', lastName: 'Тестов' }] }] }) } as unknown as Conn
}

describe('range rating uses the existing accrual calculation', () => {
  it.each([
    ['week', '2026-11-10', '2026-11-09', '2026-11-15', '2026-11-13'],
    ['month', '2026-11-10', '2026-11-01', '2026-11-30', '2026-11-30'],
  ] as const)('preserves %s scores and legacy bounds, including weekend events', async (period, at, from, to, legacyTo) => {
    const conn = connection([makeTask('weekday'), makeTask('weekend', { completedAt: '2026-11-15T10:00:00Z', dueDate: '2026-11-16' })])
    const legacy = await loadRating(conn, period, at, NOW)
    const range = await loadRatingForPeriod(conn, { kind: 'range', from, to }, NOW)
    expect(legacy.to).toBe(legacyTo)
    expect(range.to).toBe(to)
    expect(range.rows).toEqual(legacy.rows)
    expect(range.noTasks).toEqual(legacy.noTasks)
  })
  it('counts acceptance by the accepted submission date and never awards pending review', async () => {
    const conn = connection([
      makeTask('accepted', { dueDate: '2026-10-30', lastSubmittedAt: '2026-10-30T10:00:00Z', completedAt: '2026-11-10T10:00:00Z' }),
      makeTask('pending', { status: 'review', dueDate: '2026-11-30', lastSubmittedAt: '2026-10-30T10:00:00Z', completedAt: null }),
    ], [
      { id: 'submission', taskId: 'accepted', type: 'task_submitted', payload: {}, at: '2026-10-30T10:00:00Z' },
      { id: 'acceptance', taskId: 'accepted', type: 'task_completed', payload: { submissionEventId: 'submission' }, at: '2026-11-10T10:00:00Z' },
      { id: 'pending-submission', taskId: 'pending', type: 'task_submitted', payload: {}, at: '2026-10-30T10:00:00Z' },
    ])
    const october = await loadRatingForPeriod(conn, { kind: 'range', from: '2026-10-30', to: '2026-10-30' }, NOW)
    expect(october.rows).toEqual([expect.objectContaining({ done: 1, doneOnTime: 1, points: 10 })])
    const november = await loadRatingForPeriod(conn, { kind: 'range', from: '2026-11-01', to: '2026-11-30' }, NOW)
    expect(november.rows).toEqual([])
  })
  it('includes a former responsible in all-time bounds from legacy reassignment history within the audience', async () => {
    const conn = connection([
      makeTask('handoff', { responsibleId: 'author', status: 'in_progress', dueDate: '2026-11-09', completedAt: null }),
      makeTask('unrelated', { responsibleId: 'other', createdAt: '2020-01-07T10:00:00Z' }),
    ], [
      { id: 'change', taskId: 'handoff', type: 'task_updated', at: '2026-11-11T12:00:00Z', payload: { changes: { responsibleId: { from: 'person', to: 'author' } } } },
    ])
    const all = await loadRatingForPeriod(conn, { kind: 'all' }, NOW, new Set(['person']))
    expect(all).toMatchObject({ from: '2026-10-01', rows: [{ userId: 'person', points: -5, done: 0 }] })
  })
  it('retains the manager credit in all-time bounds after the employee leaves the visible branch', async () => {
    const conn = connection([makeTask('moved', { responsibleId: 'away' })], [
      { id: 's', taskId: 'moved', type: 'task_submitted', at: '2026-11-09T12:00:00Z',
        payload: { responsibleIds: ['away'], ratingManagerIds: ['person'], dueDate: '2026-11-12', dueTime: null } },
      { id: 'c', taskId: 'moved', type: 'task_completed', at: '2026-11-10T10:00:00Z', payload: { submissionEventId: 's' } },
    ])
    const all = await loadRatingForPeriod(conn, { kind: 'all' }, NOW, new Set(['person']))
    expect(all).toMatchObject({ from: '2026-11-09', rows: [{ userId: 'person', points: 1, done: 0 }] })
  })

  it('covers years/all history without repeating a lifetime overdue cap or inventing no-task places', async () => {
    const conn = connection([
      makeTask('old', { createdAt: '2022-01-10T00:00:00Z', dueDate: '2022-02-01', completedAt: '2022-01-11T10:00:00Z' }),
      makeTask('overdue', { status: 'in_progress', dueDate: '2026-01-13', createdAt: '2026-01-12T00:00:00Z', completedAt: null }),
    ])
    const year = await loadRatingForPeriod(conn, { kind: 'range', from: '2026-01-01', to: '2026-12-31' }, NOW)
    expect(year.rows).toEqual([expect.objectContaining({ points: -15, done: 0 })])
    const all = await loadRatingForPeriod(conn, { kind: 'all' }, NOW)
    expect(all).toMatchObject({ period: 'all', from: '2022-01-10', to: '2026-11-12', rows: [expect.objectContaining({ points: -3, done: 1 })] })
    const empty = await loadRatingForPeriod(connection([]), { kind: 'all' }, NOW)
    expect(empty).toMatchObject({ from: '2026-11-12', to: '2026-11-12', rows: [], noTasks: ['person'] })
    const backdated = await loadRatingForPeriod(connection([makeTask('backdated', { status: 'in_progress', dueDate: '2020-01-15', completedAt: null })]), { kind: 'all' }, NOW)
    expect(backdated).toMatchObject({ from: '2020-01-15', rows: [expect.objectContaining({ points: -15 })] })
  })
})
