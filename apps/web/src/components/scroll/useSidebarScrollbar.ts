import { useLayoutEffect, useRef } from 'react'
import { SCROLL_EPSILON } from './geometry'

/** Persistent phone indicator; scrolling itself stays native, including momentum and keyboard input. */
export function useSidebarScrollbar(open: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLSpanElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const node = ref.current
    const track = trackRef.current
    const thumb = thumbRef.current
    if (!node || !track || !thumb) return

    const measure = () => {
      const size = node.clientHeight
      const extent = node.scrollHeight
      const range = extent - size
      track.hidden = size <= 0 || range <= SCROLL_EPSILON
      if (track.hidden) return
      const thumbSize = Math.min(size, Math.max(32, size * size / extent))
      // Clamp rubber-band overscroll on iOS to the ends of the track.
      const progress = Math.max(0, Math.min(1, node.scrollTop / range))
      thumb.style.height = `${thumbSize}px`
      thumb.style.transform = `translateY(${progress * (size - thumbSize)}px)`
    }

    let frame = 0
    let active = true
    const schedule = () => {
      if (!frame && active) frame = requestAnimationFrame(() => { frame = 0; measure() })
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(node)
    // The content wrapper changes height when departments fold, fonts load or live data changes.
    if (node.firstElementChild) resize.observe(node.firstElementChild)
    node.addEventListener('scroll', schedule, { passive: true })
    measure()
    return () => {
      active = false
      cancelAnimationFrame(frame)
      resize.disconnect()
      node.removeEventListener('scroll', schedule)
    }
  }, [open])

  return { ref, trackRef, thumbRef }
}
