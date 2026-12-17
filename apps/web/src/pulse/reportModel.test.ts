import { describe, expect, it } from 'vitest'
import type { PulseRangeFigures, Task, UserDto } from '@task-manager/shared/model'
import { inScope, isLastMonthWindow, matchesQuickFilter, noFilters, previousPeriod, visibleOverdue } from './reportModel'

describe('Pulse report presentation', () => {
  it('uses the preceding inclusive interval across a leap day and skips all time', () => {
    expect(previousPeriod({ kind: 'range', from: '2024-03-01', to: '2024-03-02' })).toEqual({ kind: 'range', from: '2024-02-28', to: '2024-02-29' })
    expect(previousPeriod({ kind: 'all' })).toBeNull()
    expect(isLastMonthWindow({ kind: 'range', from: '2026-11-15', to: '2026-12-14' }, '2026-12-14')).toBe(true)
    expect(isLastMonthWindow({ kind: 'range', from: '2026-11-14', to: '2026-12-13' }, '2026-12-14')).toBe(false)
  })

  it('keeps waiting, review, overdue and the official workload level separate', () => {
    const row = { now: { review: 2, waiting: 0, overdue: 1 }, load: { level: 'overloaded' } } as PulseRangeFigures
    expect(matchesQuickFilter(row, 'overloaded')).toBe(true)
    expect(matchesQuickFilter(row, 'waiting')).toBe(false)
    expect(matchesQuickFilter(row, 'overdue')).toBe(true)
  })

  it('narrows department, office and subdivision together, including all-subdivision members', () => {
    const user = { unitId: 'u', officeId: 'o', divisionScope: 'all', divisionIds: [] } as unknown as UserDto
    expect(inScope(user, { unit: 'u', office: 'o', division: 'd' })).toBe(true)
    expect(inScope(user, { ...noFilters, office: 'other' })).toBe(false)
    expect(inScope({ ...user, divisionScope: 'selected', divisionIds: ['e'] }, { ...noFilters, division: 'd' })).toBe(false)
  })

  it('offers active overdue assignments, including the second responsible person, excluding coexecutors', () => {
    const task = { id: 'a', status: 'new', dueDate: '2026-11-01', dueTime: null, responsibleId: 'b', responsibleIds: ['b','c'], coexecutorIds: ['d'], declinedAt: null, cancelled: false } as Task
    const now = new Date('2026-12-14T11:00:00Z')
    expect(visibleOverdue([task, { ...task, status: 'review' }, { ...task, cancelled: true }, { ...task, declinedAt: now.toISOString() }], 'c', now)).toEqual([task])
    expect(visibleOverdue([task], 'd', now)).toEqual([])
  })
})
