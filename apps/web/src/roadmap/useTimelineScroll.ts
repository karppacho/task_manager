import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { daysBetween, type TimeRange } from './layout'

/** Today stands this far into the visible part of the timeline, so that the days just gone are in view too. */
const TODAY_AT = 0.3
/** One step of the arrows: most of what is visible. */
const PAGE_STEP = 0.8

const motion = (): ScrollBehavior => (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth')

/**
 * Scrolling of the timeline: it opens on today, keeps the same date at the left edge when the scale or the first day of the
 * timeline changes, and steps to the earlier and later days. `grid` is the element that starts where the days start (after the
 * names column when that sticks to the left).
 */
export function useTimelineScroll(scroller: RefObject<HTMLElement | null>, grid: RefObject<HTMLElement | null>, range: TimeRange, dayWidth: number, todayIndex: number) {
  // The last position the person left it at: the browser cuts the real one short as soon as the timeline gets narrower.
  const scrolled = useRef(0)
  const shown = useRef<{ from: string; dayWidth: number } | null>(null)

  const visibleWidth = useCallback(() => {
    const el = scroller.current
    return el ? Math.max(0, el.clientWidth - (grid.current?.offsetLeft ?? 0)) : 0
  }, [scroller, grid])

  const toToday = useCallback(
    (smooth: boolean) => {
      const el = scroller.current
      if (!el) return
      el.scrollTo({ left: Math.max(0, todayIndex * dayWidth - visibleWidth() * TODAY_AT), behavior: smooth ? motion() : 'auto' })
      if (!smooth) scrolled.current = el.scrollLeft
    },
    [scroller, todayIndex, dayWidth, visibleWidth],
  )

  const step = useCallback(
    (direction: -1 | 1) => scroller.current?.scrollBy({ left: direction * visibleWidth() * PAGE_STEP, behavior: motion() }),
    [scroller, visibleWidth],
  )

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const remember = () => {
      scrolled.current = el.scrollLeft
    }
    el.addEventListener('scroll', remember, { passive: true })
    return () => el.removeEventListener('scroll', remember)
  }, [scroller])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const before = shown.current
    shown.current = { from: range.from, dayWidth }
    if (!before) return toToday(false)
    if (before.from === range.from && before.dayWidth === dayWidth) return
    // The scale changed, or the earliest day did: the date at the left edge stays there.
    el.scrollLeft = Math.max(0, (daysBetween(range.from, before.from) + scrolled.current / before.dayWidth) * dayWidth)
    scrolled.current = el.scrollLeft
  }, [scroller, range.from, dayWidth, toToday])

  return { toToday, step }
}
