import { describe, expect, it } from 'vitest'
import { makeTask } from '../../../../packages/shared/src/model/testing'
import { buildRoadmap, type RoadmapInput } from './layout'

const input = (tasks: RoadmapInput['tasks']): RoadmapInput => ({ tasks, users: new Map(), units: new Map(), now: new Date('2026-11-12T12:00:00Z'), today: '2026-11-12', scale: 'weeks', grouping: 'responsible', showDone: true })
const task = (id: string, from: string, to: string) => makeTask({ id, title: id, createdAt: `${from}T09:00:00Z`, dueDate: to })

describe('roadmap viewport from an authorized complete source', () => {
  it('includes interval intersections rather than filtering on creation or deadline alone', () => {
    const model = buildRoadmap({ ...input([
      task('spanning', '2019-12-01', '2020-02-01'), task('left-edge', '2019-12-31', '2020-01-01'),
      task('right-edge', '2020-01-31', '2020-02-15'), task('before', '2019-01-01', '2019-12-31'), task('after', '2020-02-01', '2020-02-03'),
    ]), window: { from: '2020-01-01', to: '2020-01-31' } })
    expect(model.range).toEqual({ from: '2020-01-01', to: '2020-01-31', days: 31 })
    expect(model.groups.flatMap(group => group.rows.map(row => row.task.id)).sort()).toEqual(['left-edge', 'right-edge', 'spanning'])
    expect(model.todayIndex).toBeGreaterThan(model.range.days)
  })
  it('keeps the same window when switching grouping and scale and clips bars at both edges', () => {
    for (const scale of ['weeks', 'months'] as const) for (const grouping of ['responsible', 'unit'] as const) {
      const model = buildRoadmap({ ...input([task('old', '2019-01-01', '2021-01-01')]), scale, grouping, window: { from: '2020-01-01', to: '2020-01-31' } })
      expect(model.range.days).toBe(31)
      expect(model.groups[0]!.rows[0]!.bar).toMatchObject({ start: 0, end: 30, clippedStart: true, clippedEnd: true })
    }
  })
  it('all time includes supplied history beyond the old today-centred cap', () => {
    const model = buildRoadmap({ ...input([task('old', '2010-01-01', '2010-02-01')]), window: 'all' })
    expect(model.range.from).toBe('2010-01-01')
    expect(model.groups[0]!.rows[0]!.bar.clippedStart).toBe(false)
  })
  it('does not include done tasks when the separate switch is off', () => {
    const model = buildRoadmap({ ...input([{ ...task('done', '2020-01-01', '2020-01-10'), status: 'done' }]), showDone: false, window: { from: '2020-01-01', to: '2020-01-31' } })
    expect(model.rowCount).toBe(0)
  })
})
