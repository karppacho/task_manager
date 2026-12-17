import { describe, expect, it } from 'vitest'
import type { Task } from '@task-manager/shared/model'
import { activeTaskCounts } from './activeTaskCounts'

const task = (id: string, status: Task['status'] = 'new', unitId: string | null = 'sales', cancelled = false) => ({
  task: { id, status, cancelled },
  unit: unitId === null ? null : { id: unitId },
})
const units = [{ id: 'sales', name: 'Продажи' }, { id: 'support', name: 'Поддержка' }, { id: 'empty', name: 'Новый отдел' }]

describe('active task counters', () => {
  it('shows five active tasks for two new, three in progress and four completed tasks', () => {
    const visible = [
      ...Array.from({ length: 2 }, (_, i) => task(`new-${i}`)),
      ...Array.from({ length: 3 }, (_, i) => task(`progress-${i}`, 'in_progress')),
      ...Array.from({ length: 4 }, (_, i) => task(`done-${i}`, 'done')),
    ]
    expect(visible.length).toBe(9) // The former counter included completed tasks.
    expect(activeTaskCounts(visible, units)).toEqual({
      taskCount: 5,
      unitCounts: [{ unit: units[0], count: 5 }, { unit: units[1], count: 0 }, { unit: units[2], count: 0 }],
    })
  })

  it('excludes cancelled tasks, review and unknown future statuses from both counters', () => {
    const visible = [
      task('active'),
      task('cancelled-new', 'new', 'sales', true),
      task('cancelled-progress', 'in_progress', 'support', true),
      task('review', 'review' as Task['status']),
      task('future', 'paused' as Task['status']),
    ]
    expect(activeTaskCounts(visible, units)).toEqual({
      taskCount: 1,
      unitCounts: [{ unit: units[0], count: 1 }, { unit: units[1], count: 0 }, { unit: units[2], count: 0 }],
    })
  })

  it('matches the resolved department ID and keeps tasks without a known department in the total', () => {
    const visible = [task('sales'), task('support', 'in_progress', 'support'), task('none', 'new', null), task('missing', 'new', 'removed')]
    expect(activeTaskCounts(visible, units)).toEqual({
      taskCount: 4,
      unitCounts: [{ unit: units[0], count: 1 }, { unit: units[1], count: 1 }, { unit: units[2], count: 0 }],
    })
  })

  it('counts repeated task IDs once, including separate resolved copies', () => {
    expect(activeTaskCounts([task('same'), task('same'), task('other', 'in_progress', 'support')], units)).toEqual({
      taskCount: 2,
      unitCounts: [{ unit: units[0], count: 1 }, { unit: units[1], count: 1 }, { unit: units[2], count: 0 }],
    })
  })

  it('recomputes both counters after live completion, reopening, department changes and removal', () => {
    let visible = [task('one'), task('two', 'in_progress', 'support')]
    const counts = () => {
      const result = activeTaskCounts(visible, units)
      return [result.taskCount, ...result.unitCounts.map(({ count }) => count)]
    }
    expect(counts()).toEqual([2, 1, 1, 0])
    visible = visible.map((entry) => entry.task.id === 'one' ? task('one', 'done') : entry)
    expect(counts()).toEqual([1, 0, 1, 0])
    visible = visible.map((entry) => entry.task.id === 'one' ? task('one', 'in_progress', 'support') : entry)
    expect(counts()).toEqual([2, 0, 2, 0])
    visible = visible.filter((entry) => entry.task.id !== 'two')
    expect(counts()).toEqual([1, 0, 1, 0])
    visible.push(task('three'))
    expect(counts()).toEqual([2, 1, 1, 0])
  })

  it('returns zeroes for no visible tasks without changing the department list', () => {
    const result = activeTaskCounts([], units)
    expect(result.taskCount).toBe(0)
    expect(result.unitCounts.map(({ unit, count }) => [unit.id, count])).toEqual([['sales', 0], ['support', 0], ['empty', 0]])
    expect(result.unitCounts[0].unit).toBe(units[0])
  })
})
