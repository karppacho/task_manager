import { describe, expect, it } from 'vitest'
import { IDLE, isActive, reduce, type TourEvent, type TourState } from './machine'

const run = (events: TourEvent[], from: TourState = IDLE) => events.reduce(reduce, from)
const showing = (index: number, total = 3): TourState => ({ status: 'showing', index, total, framed: true })

describe('tour machine', () => {
  it('goes through the steps in order and finishes', () => {
    let state = run([{ type: 'start', total: 2 }])
    expect(state).toEqual({ status: 'preparing', index: 0, total: 2 })
    state = run([{ type: 'resolved', index: 0, framed: true }], state)
    expect(state).toEqual({ status: 'showing', index: 0, total: 2, framed: true })
    state = run([{ type: 'next' }, { type: 'resolved', index: 1, framed: false }], state)
    expect(state).toEqual({ status: 'showing', index: 1, total: 2, framed: false })
    expect(run([{ type: 'next' }], state)).toEqual({ status: 'ended', reason: 'finished' })
  })

  it('does not start without steps or twice', () => {
    expect(run([{ type: 'start', total: 0 }])).toBe(IDLE)
    const started = run([{ type: 'start', total: 2 }])
    expect(run([{ type: 'start', total: 5 }], started)).toBe(started)
  })

  it('drops a late answer for another step', () => {
    const preparing: TourState = { status: 'preparing', index: 1, total: 3 }
    expect(run([{ type: 'resolved', index: 0, framed: true }], preparing)).toBe(preparing)
    expect(run([{ type: 'resolved', index: 1, framed: true }], showing(1))).toEqual(showing(1))
    // after the end nothing comes back to life
    const ended: TourState = { status: 'ended', reason: 'exited' }
    expect(run([{ type: 'resolved', index: 1, framed: true }, { type: 'next' }, { type: 'back' }], ended)).toBe(ended)
  })

  it('goes back one step, but not before the first', () => {
    expect(run([{ type: 'back' }], showing(2))).toEqual({ status: 'preparing', index: 1, total: 3 })
    expect(run([{ type: 'back' }], showing(0))).toEqual(showing(0))
  })

  it('ignores next and back while a step is being prepared', () => {
    const preparing: TourState = { status: 'preparing', index: 1, total: 3 }
    expect(run([{ type: 'next' }, { type: 'back' }], preparing)).toBe(preparing)
  })

  it('exit, leave and fail end the tour from any active state, with their own reason', () => {
    const preparing: TourState = { status: 'preparing', index: 0, total: 2 }
    for (const from of [preparing, showing(1)]) {
      expect(run([{ type: 'exit' }], from)).toEqual({ status: 'ended', reason: 'exited' })
      expect(run([{ type: 'leave' }], from)).toEqual({ status: 'ended', reason: 'left' })
      expect(run([{ type: 'fail' }], from)).toEqual({ status: 'ended', reason: 'error' })
    }
    expect(isActive(run([{ type: 'fail' }], preparing))).toBe(false)
    // exit and leave do nothing when no tour is on
    expect(run([{ type: 'exit' }, { type: 'leave' }])).toBe(IDLE)
  })
})
