import { describe, expect, it } from 'vitest'
import type { Task } from '@task-manager/shared/model'
import { DRAG_THRESHOLD_PX, beginDrag, dueDayAfter, stepDrag, type DragEvent, type DragState, type DueChange } from './drag'
import { taskSpan, type TimeRange } from './layout'

const RANGE: TimeRange = { from: '2026-10-19', to: '2026-12-13', days: 56 }
const DAY = 36

// A task set on 20 Oct, due 29 Oct.
const row = (dueDate = '2026-10-29', createdAt = '2026-10-20T09:00:00Z') => ({
  task: { id: 't1', createdAt, dueDate } as Task,
  span: taskSpan({ createdAt, dueDate }),
})

const begin = (due?: string, created?: string): DragState => beginDrag(row(due, created), RANGE, DAY, { x: 500, scroll: 0 })

/** Plays the events one after another; returns where it ended and what was saved along the way. */
function play(state: DragState, events: DragEvent[]): { state: DragState | null; saves: DueChange[] } {
  const saves: DueChange[] = []
  let current: DragState | null = state
  for (const event of events) {
    const step = stepDrag(current, event)
    current = step.state
    if (step.save) saves.push(step.save)
  }
  return { state: current, saves }
}

const move = (dx: number, scroll = 0): DragEvent => ({ type: 'move', x: 500 + dx, scroll })

describe('beginDrag', () => {
  it('starts from the bar’s end, with the days it may reach', () => {
    expect(begin()).toMatchObject({
      taskId: 't1',
      baseDay: '2026-10-29',
      dueDay: '2026-10-29',
      minDay: '2026-10-20',
      maxDay: '2026-12-13',
      moved: false,
    })
  })

  it('starts from the day the task was set when its due day is earlier (the bar is that one day)', () => {
    expect(begin('2026-10-10')).toMatchObject({ baseDay: '2026-10-20', dueDay: '2026-10-20', minDay: '2026-10-20' })
  })
})

describe('dueDayAfter', () => {
  const start = { baseDay: '2026-10-29', minDay: '2026-10-20', maxDay: '2026-12-13', dayWidth: DAY }

  it('moves the end by whole days, to the nearest one', () => {
    expect(dueDayAfter(start, 0)).toBe('2026-10-29')
    expect(dueDayAfter(start, DAY * 2)).toBe('2026-10-31')
    expect(dueDayAfter(start, -DAY)).toBe('2026-10-28')
    expect(dueDayAfter(start, 17)).toBe('2026-10-29')
    expect(dueDayAfter(start, 19)).toBe('2026-10-30')
    expect(dueDayAfter(start, -17)).toBe('2026-10-29')
    expect(dueDayAfter(start, -19)).toBe('2026-10-28')
  })

  it('crosses a month and a year', () => {
    expect(dueDayAfter(start, DAY * 3)).toBe('2026-11-01')
    expect(dueDayAfter({ ...start, baseDay: '2026-12-30', maxDay: '2027-02-28' }, DAY * 3)).toBe('2027-01-02')
  })

  it('never goes before the day the task was set, but any day after it is fine, today or not', () => {
    expect(dueDayAfter(start, -DAY * 9)).toBe('2026-10-20')
    expect(dueDayAfter(start, -DAY * 100)).toBe('2026-10-20')
    // Before today (29 Oct) yet after the day it was set: allowed.
    expect(dueDayAfter(start, -DAY * 5)).toBe('2026-10-24')
  })

  it('never goes past the end of the timeline', () => {
    expect(dueDayAfter(start, DAY * 1000)).toBe('2026-12-13')
  })
})

describe('stepDrag', () => {
  it('a small shake of the pointer is not a drag', () => {
    const { state, saves } = play(begin(), [move(DRAG_THRESHOLD_PX - 1), move(-(DRAG_THRESHOLD_PX - 1)), { type: 'release' }])
    expect(state).toBeNull()
    expect(saves).toEqual([])
  })

  it('shows the new day while the pointer moves', () => {
    const { state } = play(begin(), [move(DAY * 3)])
    expect(state).toMatchObject({ moved: true, dueDay: '2026-11-01' })
  })

  it('releasing saves the day the bar ends on', () => {
    const { state, saves } = play(begin(), [move(DAY), move(DAY * 2), move(DAY * 5), { type: 'release' }])
    expect(state).toBeNull()
    expect(saves).toEqual([{ taskId: 't1', dueDate: '2026-11-03' }])
  })

  it('dragging an edge back earlier saves that day', () => {
    expect(play(begin(), [move(-DAY * 4), { type: 'release' }]).saves).toEqual([{ taskId: 't1', dueDate: '2026-10-25' }])
  })

  it('saves nothing when the bar is let go where it began', () => {
    expect(play(begin(), [move(DAY * 4), move(0), { type: 'release' }]).saves).toEqual([])
    expect(play(begin(), [move(DAY * 4), move(10), { type: 'release' }]).saves).toEqual([])
  })

  it('Esc cancels: nothing is saved, not even by the release that follows', () => {
    const { state, saves } = play(begin(), [move(DAY * 4), { type: 'escape' }, move(DAY * 6), { type: 'release' }])
    expect(state).toBeNull()
    expect(saves).toEqual([])
  })

  it('a pointer taken away by the browser cancels too', () => {
    const { state, saves } = play(begin(), [move(DAY * 4), { type: 'cancel' }, { type: 'release' }])
    expect(state).toBeNull()
    expect(saves).toEqual([])
  })

  it('the pointer holds the end while the timeline scrolls under it', () => {
    // 3 days of scroll with the pointer still: the bar grows with them.
    const { saves } = play(begin(), [move(0, DAY * 3), { type: 'release' }])
    expect(saves).toEqual([{ taskId: 't1', dueDate: '2026-11-01' }])
    expect(play(begin(), [move(DAY * 2, DAY * 2), { type: 'release' }]).saves).toEqual([{ taskId: 't1', dueDate: '2026-11-02' }])
  })

  it('is not stopped at today: a due day in the past is kept as dragged', () => {
    expect(play(begin(), [move(-DAY * 6), { type: 'release' }]).saves).toEqual([{ taskId: 't1', dueDate: '2026-10-23' }])
  })

  it('cannot go before the day the task was set', () => {
    expect(play(begin(), [move(-DAY * 30), { type: 'release' }]).saves).toEqual([{ taskId: 't1', dueDate: '2026-10-20' }])
  })

  it('a bar drawn as one day (due before it was set) is not saved when it ends on the same day again', () => {
    expect(play(begin('2026-10-10'), [move(DAY * 3), move(5), { type: 'release' }]).saves).toEqual([])
    expect(play(begin('2026-10-10'), [move(-DAY * 3), { type: 'release' }]).saves).toEqual([])
    expect(play(begin('2026-10-10'), [move(DAY * 3), { type: 'release' }]).saves).toEqual([{ taskId: 't1', dueDate: '2026-10-23' }])
  })

  it('ignores events when no drag is going', () => {
    for (const event of [move(DAY), { type: 'release' }, { type: 'escape' }, { type: 'cancel' }] as DragEvent[]) {
      expect(stepDrag(null, event)).toEqual({ state: null, save: null })
    }
  })
})
