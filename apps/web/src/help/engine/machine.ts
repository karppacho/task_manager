// The tour's state machine: pure, no DOM. The steps go one after another; a step is `preparing` while its anchor is
// being looked for (async, cancelled with an AbortSignal) and `showing` once the card can be drawn.

export type EndReason = 'finished' | 'exited' | 'left' | 'error'

export type TourState =
  | { status: 'idle' }
  | { status: 'preparing'; index: number; total: number }
  /** `framed`: the anchor was found and can be pointed at; otherwise the step is shown without a frame. */
  | { status: 'showing'; index: number; total: number; framed: boolean }
  | { status: 'ended'; reason: EndReason }

export type TourEvent =
  | { type: 'start'; total: number }
  /** The anchor of step `index` is looked up. A late answer for another step is dropped. */
  | { type: 'resolved'; index: number; framed: boolean }
  | { type: 'next' }
  | { type: 'back' }
  /** The person closed the tour (button, Esc, Back, swipe). */
  | { type: 'exit' }
  /** The person went to another screen. */
  | { type: 'leave' }
  /** Anything unexpected: the tour ends and takes its overlay with it. */
  | { type: 'fail' }

export const IDLE: TourState = { status: 'idle' }

export function isActive(state: TourState): boolean {
  return state.status === 'preparing' || state.status === 'showing'
}

export function reduce(state: TourState, event: TourEvent): TourState {
  switch (event.type) {
    case 'start':
      if (isActive(state) || event.total <= 0) return state
      return { status: 'preparing', index: 0, total: event.total }
    case 'resolved':
      if (state.status !== 'preparing' || state.index !== event.index) return state
      return { status: 'showing', index: state.index, total: state.total, framed: event.framed }
    case 'next':
      if (state.status !== 'showing') return state
      if (state.index + 1 >= state.total) return { status: 'ended', reason: 'finished' }
      return { status: 'preparing', index: state.index + 1, total: state.total }
    case 'back':
      if (state.status !== 'showing' || state.index === 0) return state
      return { status: 'preparing', index: state.index - 1, total: state.total }
    case 'exit':
      return isActive(state) ? { status: 'ended', reason: 'exited' } : state
    case 'leave':
      return isActive(state) ? { status: 'ended', reason: 'left' } : state
    case 'fail':
      return state.status === 'ended' ? state : { status: 'ended', reason: 'error' }
  }
}
