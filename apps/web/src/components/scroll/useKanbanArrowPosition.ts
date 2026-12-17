import { useLayoutEffect, useRef, type RefObject } from 'react'
import { kanbanArrowPosition } from './kanbanArrowPosition'

/** Owns only the board's positioning markers, never the shared arrow buttons. */
export function followKanbanArrows(area: HTMLElement) {
  const mobile = window.matchMedia('(max-width: 900px)')
  let frame = 0
  let stopMobile: (() => void) | undefined
  const clear = () => {
    area.style.removeProperty('--kanban-arrow-center')
    delete area.dataset.kanbanArrowFollow
    delete area.dataset.kanbanArrowHidden
  }
  const update = () => {
    frame = 0
    const visual = window.visualViewport
    const position = kanbanArrowPosition(area.getBoundingClientRect(), {
      top: visual?.offsetTop ?? 0,
      height: visual?.height ?? window.innerHeight,
    })
    const top = `${position.top}px`
    if (area.style.getPropertyValue('--kanban-arrow-center') !== top) area.style.setProperty('--kanban-arrow-center', top)
    const hidden = String(position.hidden)
    if (area.dataset.kanbanArrowHidden !== hidden) area.dataset.kanbanArrowHidden = hidden
  }
  const refresh = () => { if (stopMobile && !frame) frame = window.requestAnimationFrame(update) }
  const activate = () => {
    stopMobile?.()
    stopMobile = undefined
    if (!mobile.matches) return
    const visual = window.visualViewport
    const resize = new ResizeObserver(refresh)
    stopMobile = () => {
      document.removeEventListener('scroll', refresh, true)
      window.removeEventListener('resize', refresh)
      window.removeEventListener('orientationchange', refresh)
      visual?.removeEventListener('resize', refresh)
      visual?.removeEventListener('scroll', refresh)
      resize.disconnect()
      window.cancelAnimationFrame(frame)
      frame = 0
      clear()
    }
    document.addEventListener('scroll', refresh, { capture: true, passive: true })
    window.addEventListener('resize', refresh)
    window.addEventListener('orientationchange', refresh)
    visual?.addEventListener('resize', refresh)
    visual?.addEventListener('scroll', refresh)
    resize.observe(area)
    area.dataset.kanbanArrowFollow = ''
    update()
  }
  mobile.addEventListener('change', activate)
  activate()
  return {
    refresh,
    destroy() {
      mobile.removeEventListener('change', activate)
      stopMobile?.()
      stopMobile = undefined
    },
  }
}

export function useKanbanArrowPosition(area: RefObject<HTMLDivElement | null>, overflow: boolean) {
  const refresh = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    if (!overflow || !area.current) return
    const position = followKanbanArrows(area.current)
    refresh.current = position.refresh
    return () => { refresh.current = undefined; position.destroy() }
  }, [area, overflow])
  // Filters can move the board without changing its own size.
  useLayoutEffect(() => { refresh.current?.() })
}
