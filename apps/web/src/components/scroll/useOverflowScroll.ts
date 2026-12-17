import { useCallback, useId, useLayoutEffect, useState, type RefObject } from 'react'
import { NO_OVERFLOW, overflowState, scrollDestination, type ScrollAxis } from './geometry'

interface Options {
  axis?: ScrollAxis
  snapSelector?: string
  /** Full space before controls are inserted, only needed for the sidebar's independent scroll viewport. */
  overflowViewport?: RefObject<HTMLElement | null>
}

export function useOverflowScroll({ axis = 'x', snapSelector, overflowViewport }: Options = {}) {
  const id = `scroll-${useId()}`
  const [node, setNode] = useState<HTMLElement | null>(null)
  const [state, setState] = useState(NO_OVERFLOW)
  const measure = useCallback(() => {
    let available: number | undefined
    const viewport = overflowViewport?.current
    if (viewport) {
      const style = getComputedStyle(viewport)
      available = axis === 'x'
        ? viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        : viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    }
    const next = node
      ? axis === 'x' ? overflowState(node.scrollLeft, node.clientWidth, node.scrollWidth, available) : overflowState(node.scrollTop, node.clientHeight, node.scrollHeight, available)
      : NO_OVERFLOW
    setState(previous => previous.overflow === next.overflow && previous.before === next.before && previous.after === next.after ? previous : next)
  }, [node, axis, overflowViewport])

  useLayoutEffect(() => {
    if (!node) return
    let frame = 0
    let active = true
    const schedule = () => { if (!frame && active) frame = requestAnimationFrame(() => { frame = 0; measure() }) }
    const resize = new ResizeObserver(schedule)
    const observed = new Set<Element>()
    const observe = () => {
      const current = new Set<Element>([node, ...node.children, ...(overflowViewport?.current ? [overflowViewport.current] : [])])
      for (const element of observed) if (!current.has(element)) { resize.unobserve(element); observed.delete(element) }
      for (const element of current) if (!observed.has(element)) { resize.observe(element); observed.add(element) }
    }
    const mutations = new MutationObserver(() => { observe(); schedule() })
    observe()
    mutations.observe(node, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] })
    node.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    document.fonts?.addEventListener('loadingdone', schedule)
    void document.fonts?.ready.then(schedule)
    measure()
    return () => {
      active = false
      cancelAnimationFrame(frame)
      resize.disconnect()
      mutations.disconnect()
      node.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      document.fonts?.removeEventListener('loadingdone', schedule)
    }
  }, [node, measure, overflowViewport])

  const move = (direction: -1 | 1) => {
    if (!node) return
    const elements = snapSelector ? [...node.querySelectorAll<HTMLElement>(snapSelector)] : null
    const origin = elements?.[0]?.getBoundingClientRect()
    const stops = origin && elements ? elements.map(element => {
      const rect = element.getBoundingClientRect()
      return axis === 'x' ? rect.left - origin.left : rect.top - origin.top
    }) : undefined
    const target = axis === 'x'
      ? scrollDestination(node.scrollLeft, node.clientWidth, node.scrollWidth, direction, stops)
      : scrollDestination(node.scrollTop, node.clientHeight, node.scrollHeight, direction, stops)
    const behavior = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    node.scrollTo({ [axis === 'x' ? 'left' : 'top']: target, behavior })
  }
  return { id, ref: setNode, ...state, axis, move, measure }
}
