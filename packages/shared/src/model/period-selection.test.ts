import { describe, expect, it } from 'vitest'
import { AnalyticsQuery, CalendarDay, PeriodSelection, analyticsQueryOf, periodPreset, selectionBounds } from './period-selection'
import { TaskHistoryQuery } from './api'
import { NO_FILTERS, matchesDue, matchesDuePeriod, matchesFilters, type TaskListItem } from './task-filters'
import type { Task } from './types'

describe('explicit Moscow periods', () => {
  it('uses inclusive rolling dates and calendar weeks across Moscow midnight', () => {
    const now = new Date('2026-01-04T21:00:00Z')
    expect(periodPreset('last7', now)).toEqual({ kind: 'range', from: '2025-12-30', to: '2026-01-05' })
    expect(periodPreset('last30', now)).toEqual({ kind: 'range', from: '2025-12-07', to: '2026-01-05' })
    expect(periodPreset('week', now)).toEqual({ kind: 'range', from: '2026-01-05', to: '2026-01-11' })
    expect(periodPreset('month', now)).toEqual({ kind: 'range', from: '2026-01-01', to: '2026-01-31' })
    expect(periodPreset('year', now)).toEqual({ kind: 'range', from: '2026-01-01', to: '2026-12-31' })
    expect(periodPreset('all', now)).toEqual({ kind: 'all' })
    expect(selectionBounds({ kind: 'all' }, now, ['2022-04-02', '2024-01-01'])).toEqual({ from: '2022-04-02', to: '2026-01-05' })
  })
  it('rejects impossible, reversed and mixed modes', () => {
    for (const date of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-1-01', '0000-01-01']) expect(CalendarDay.safeParse(date).success).toBe(false)
    expect(CalendarDay.parse('2024-02-29')).toBe('2024-02-29')
    for (const query of [
      { period: 'range' }, { period: 'range', from: '2026-01-01' },
      { period: 'range', from: '2026-02-01', to: '2026-01-01' },
      { period: 'range', from: '2026-01-01', to: '2026-01-01', at: '2026-01-01' },
      { period: 'all', at: '2026-01-01' }, { period: 'all', from: '2026-01-01' },
      { period: 'week', to: '2026-01-01' }, { from: '2026-01-01', to: '2026-01-02' },
    ]) expect(AnalyticsQuery.safeParse(query).success).toBe(false)
    expect(AnalyticsQuery.parse({})).toEqual({ period: 'week' })
    expect(analyticsQueryOf({ kind: 'all' })).toEqual({ period: 'all' })
    expect(PeriodSelection.safeParse({ kind: 'range', from: '2026-02-01', to: '2026-01-01' }).success).toBe(false)
  })
  it('keeps completion filters separate and requires paired deadline/window bounds', () => {
    expect(TaskHistoryQuery.parse({ scope: 'all', dueFrom: '2026-01-01', dueTo: '2026-01-31', from: '2025-01-01' }).limit).toBe(50)
    for (const query of [
      { dueFrom: '2026-01-01' }, { windowTo: '2026-01-01' },
      { dueFrom: '2026-02-01', dueTo: '2026-01-01' },
      { dueFrom: '2026-01-01', dueTo: '2026-01-31', windowFrom: '2026-01-01', windowTo: '2026-01-31' },
    ]) expect(TaskHistoryQuery.safeParse({ scope: 'all', ...query }).success).toBe(false)
  })
  it('uses inclusive deadline bounds without changing completion days or legacy next-seven-days', () => {
    const task = { dueDate: '2026-06-15', completedAt: '2026-07-01T21:30:00Z', title: 'Task', description: '', responsibleId: 'person', authorId: 'author', status: 'done', priority: 'medium' } as Task
    const item: TaskListItem = { task, unit: null, hot: false, overdue: false }
    expect(matchesFilters(item, { ...NO_FILTERS, dueFrom: '2026-06-15', dueTo: '2026-06-15', closedFrom: '2026-07-02', closedTo: '2026-07-02' }, '2026-11-12')).toBe(true)
    expect(matchesFilters(item, { ...NO_FILTERS, dueFrom: '2026-06-16', dueTo: '2026-07-31' }, '2026-11-12')).toBe(false)
    expect(matchesFilters(item, { ...NO_FILTERS, closedFrom: '2026-06-15', closedTo: '2026-06-15' }, '2026-11-12')).toBe(false)
    expect(matchesDuePeriod({ dueDate: '' }, undefined, undefined)).toBe(true)
    expect(matchesDuePeriod({ dueDate: '' }, '2026-01-01', '2026-12-31')).toBe(false)
    expect(matchesDue({ task: { ...task, dueDate: '2026-06-22' }, overdue: false }, 'week', '2026-06-15')).toBe(true)
    expect(matchesDue({ task: { ...task, dueDate: '2026-06-15' }, overdue: false }, 'week', '2026-06-15')).toBe(false)
    expect(matchesDue({ task: { ...task, dueDate: '2026-06-23' }, overdue: false }, 'week', '2026-06-15')).toBe(false)
  })
})
