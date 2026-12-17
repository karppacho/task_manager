import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { beginDrag, stepDrag, type DragEvent, type DragState, type DueChange } from './drag'
import type { RoadmapRow, TimeRange } from './layout'

/** The due day a bar is being dragged to; null while nothing is dragged. */
export interface DuePreview {
  taskId: string
  dueDay: string
}

/**
 * Turns the mouse and the keyboard into the steps of drag.ts. A drag starts on the handle at the right edge of a bar (`begin`);
 * the pointer is followed on the window, so it may leave the bar; Esc cancels. Saving is the caller's: `onSave` gets the new due day.
 */
export function useDueDrag(scroller: RefObject<HTMLElement | null>, onSave: (change: DueChange) => void) {
  const state = useRef<DragState | null>(null)
  // Takes the listeners of the drag off the window; the click guard is on its own, it outlives an Esc.
  const stop = useRef<(() => void) | null>(null)
  const dropGuard = useRef<(() => void) | null>(null)
  const save = useRef(onSave)
  const [preview, setPreview] = useState<DuePreview | null>(null)

  useEffect(() => {
    save.current = onSave
  })

  const apply = useCallback((event: DragEvent) => {
    const step = stepDrag(state.current, event)
    state.current = step.state
    const next = step.state?.moved ? { taskId: step.state.taskId, dueDay: step.state.dueDay } : null
    // The same day again is not a new picture.
    setPreview((now) => (now?.taskId === next?.taskId && now?.dueDay === next?.dueDay ? now : next))
    if (!step.state) {
      stop.current?.()
      stop.current = null
    }
    if (step.save) save.current(step.save)
  }, [])

  const begin = useCallback(
    (event: ReactPointerEvent<HTMLElement>, row: RoadmapRow, range: TimeRange, dayWidth: number) => {
      // The main button of a mouse or a pen; one drag at a time.
      if (event.button !== 0 || state.current) return
      event.preventDefault()
      event.stopPropagation()
      const handle = event.currentTarget
      const { pointerId } = event
      try {
        handle.setPointerCapture(pointerId)
      } catch {
        // The pointer is gone already; the window listeners below still see the rest.
      }
      const el = scroller.current
      const scrollNow = () => el?.scrollLeft ?? 0
      let lastX = event.clientX
      state.current = beginDrag(row, range, dayWidth, { x: lastX, scroll: scrollNow() })

      // The button let go ends in a click on whatever lies under it: the handle, or the bar after Esc. It is no click on the task.
      // The window sees it before the page does; the guard goes once the button is up (the click follows at once).
      dropGuard.current?.()
      const swallow = (e: MouseEvent) => {
        e.stopPropagation()
        e.preventDefault()
      }
      const lift = () => {
        window.setTimeout(() => window.removeEventListener('click', swallow, true), 0)
        window.removeEventListener('pointerup', lift)
        window.removeEventListener('pointercancel', lift)
        dropGuard.current = null
      }
      window.addEventListener('click', swallow, true)
      window.addEventListener('pointerup', lift)
      window.addEventListener('pointercancel', lift)
      dropGuard.current = () => {
        window.removeEventListener('click', swallow, true)
        window.removeEventListener('pointerup', lift)
        window.removeEventListener('pointercancel', lift)
      }

      const onMove = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return
        lastX = e.clientX
        apply({ type: 'move', x: lastX, scroll: scrollNow() })
      }
      // The wheel moves the timeline under a held pointer.
      const onScroll = () => apply({ type: 'move', x: lastX, scroll: scrollNow() })
      const onUp = (e: PointerEvent) => {
        if (e.pointerId === pointerId) apply({ type: 'release' })
      }
      const onCancel = (e: PointerEvent) => {
        if (e.pointerId === pointerId) apply({ type: 'cancel' })
      }
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        apply({ type: 'escape' })
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onKey, true)
      el?.addEventListener('scroll', onScroll, { passive: true })
      stop.current = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onKey, true)
        el?.removeEventListener('scroll', onScroll)
        try {
          handle.releasePointerCapture(pointerId)
        } catch {
          // Released with the button already.
        }
      }
    },
    [apply, scroller],
  )

  // Leaving the page in the middle of a drag drops it.
  useEffect(
    () => () => {
      stop.current?.()
      stop.current = null
      dropGuard.current?.()
      dropGuard.current = null
      state.current = null
    },
    [],
  )

  return { preview, begin }
}
