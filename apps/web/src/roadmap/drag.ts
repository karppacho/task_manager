import { dayNumber, isoOfDay, type RoadmapRow, type TimeRange } from './layout'

// Dragging the right edge of a bar moves the task's due day. The rules live here, as plain steps from one state to the next, so
// that they can be tested without a pointer: the page only turns mouse and keyboard events into these events.

/** Pointer travel below this, in px, is a click and not a drag. */
export const DRAG_THRESHOLD_PX = 4

export interface DragState {
  taskId: string
  /** Pointer x (client px) and the timeline's scroll position when the button went down. */
  startX: number
  startScroll: number
  dayWidth: number
  /** The earliest due day: the day the task was set. */
  minDay: string
  /** The last day the timeline shows. */
  maxDay: string
  /** The day the bar ended on when the drag began: the due day, or the day it was set when the due day is earlier. */
  baseDay: string
  /** The due day under the pointer now. */
  dueDay: string
  /** The pointer has travelled far enough to count as a drag. */
  moved: boolean
}

export type DragEvent =
  | { type: 'move'; x: number; scroll: number }
  /** The button was let go. */
  | { type: 'release' }
  | { type: 'escape' }
  /** The browser took the pointer away (pointercancel). */
  | { type: 'cancel' }

export interface DueChange {
  taskId: string
  dueDate: string
}

export interface DragStep {
  state: DragState | null
  /** The new due day to save: only a released drag that left the bar ending on another day. */
  save: DueChange | null
}

export function beginDrag(row: Pick<RoadmapRow, 'task' | 'span'>, range: TimeRange, dayWidth: number, pointer: { x: number; scroll: number }): DragState {
  return {
    taskId: row.task.id,
    startX: pointer.x,
    startScroll: pointer.scroll,
    dayWidth,
    minDay: row.span.startDay,
    maxDay: range.to,
    baseDay: row.span.endDay,
    dueDay: row.span.endDay,
    moved: false,
  }
}

/**
 * The due day after the pointer travelled `travelPx` (to the right is later): whole days, the edge going to the nearest day. Never
 * before the day the task was set, and never past the end of the timeline.
 */
export function dueDayAfter(start: Pick<DragState, 'baseDay' | 'minDay' | 'maxDay' | 'dayWidth'>, travelPx: number): string {
  const wanted = dayNumber(start.baseDay) + Math.round(travelPx / start.dayWidth)
  return isoOfDay(Math.max(dayNumber(start.minDay), Math.min(dayNumber(start.maxDay), wanted)))
}

export function stepDrag(state: DragState | null, event: DragEvent): DragStep {
  // Whatever comes after the drag has ended (the button released over another window, a late event) changes nothing.
  if (!state) return { state: null, save: null }
  switch (event.type) {
    case 'move': {
      // The timeline may scroll under a held pointer (the wheel): the bar follows the pointer's place on it.
      const travel = event.x - state.startX + (event.scroll - state.startScroll)
      if (!state.moved && Math.abs(travel) < DRAG_THRESHOLD_PX) return { state, save: null }
      return { state: { ...state, moved: true, dueDay: dueDayAfter(state, travel) }, save: null }
    }
    case 'release':
      return { state: null, save: state.moved && state.dueDay !== state.baseDay ? { taskId: state.taskId, dueDate: state.dueDay } : null }
    case 'escape':
    case 'cancel':
      return { state: null, save: null }
  }
}
