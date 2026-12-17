import { useEffect, useRef } from 'react'
import { isIos } from '../pwa/usePush'
import { PHONE_QUERY } from '../useMedia'
import { isBackSwipe, startsInScrolledRight, swipeAction } from './edgeSwipe'
import { layers } from './layers'
import { watchRootMobileClose } from './mobileClose'

const phoneWidth = () => window.matchMedia?.(PHONE_QUERY).matches === true
const coarsePointer = () => window.matchMedia?.('(pointer: coarse)').matches === true
/** A browser without navigator.userActivation is trusted (Chrome on Android has it). */
const hasUserActivation = () => navigator.userActivation?.isActive ?? true

/**
 * What Back does when no layer is open: opens the menu (`openMenu`).
 * - iPhone: our own swipe from the left edge. With a layer open it stays out: the system swipe goes back through our history
 *   entries by itself (the registry gets its popstate), and iOS sends the page neither touchcancel nor popstate before the finger
 *   is up. A second Back from us made two navigations for one swipe, and iOS turned the second into a reload of a stale address.
 *   The exception is a layer that still waited for a tap when the swipe began (a task opened by a push): it had no entry yet,
 *   so the system swipe had nowhere to go and this one closes the layer (swipeAction).
 * - Android: native CloseWatcher at the root where available; a watchman history entry remains the fallback.
 * - Desktop: nothing, the browser's Back leaves the page as before.
 * Also rewrites the address after the registry itself went back in history (the pop lands on an older entry).
 */
export function useBackNavigation(openMenu: () => void, rewriteAddress: () => void): void {
  const openRef = useRef(openMenu)
  const rewriteRef = useRef(rewriteAddress)
  useEffect(() => {
    openRef.current = openMenu
    rewriteRef.current = rewriteAddress
  })

  useEffect(() => {
    const registry = layers()
    const ios = isIos()
    const offNativeRoot = watchRootMobileClose(registry, () => openRef.current())
    const offRoot = registry.onRootBack(() => {
      // The entry landed on keeps the address it was made with — under a task opened by a push at start, that task's
      // `?task=`: the screen's own state goes back into the address, or a reload would bring the closed task back.
      window.setTimeout(() => rewriteRef.current(), 0)
      if (phoneWidth()) openRef.current()
    })
    // The entry we landed on keeps the address from when it was made; the screen may have moved on since (a followed link).
    const offSettled = registry.onSettled(() => window.setTimeout(() => rewriteRef.current(), 0))

    let start: { x: number; y: number; scrolled: boolean; pops: number; waited: boolean } | null = null
    let cancelled = false

    const onStart = (event: TouchEvent) => {
      if (!ios) return
      cancelled = false
      if (event.touches.length !== 1 || !phoneWidth()) {
        start = null
        return
      }
      const touch = event.touches[0]
      start = {
        x: touch.clientX,
        y: touch.clientY,
        scrolled: startsInScrolledRight(event.target as Element | null),
        pops: registry.popCount(),
        // A layer is open but has no entry yet: it waits for a tap (it was opened without one, by a push).
        waited: registry.hasLayers() && registry.depth() === 0,
      }
    }
    const onEnd = (event: TouchEvent) => {
      if (!ios) {
        // At the end of a tap, not on touchstart: only then the page has a user activation. An entry added without one
        // makes Chrome mark the entry under it as skippable, and Back on the watchman would leave the app.
        if (phoneWidth() && coarsePointer() && hasUserActivation()) registry.armGuard()
        return
      }
      const began = start
      start = null
      const touch = event.changedTouches[0]
      if (!began || !touch) return
      const back = isBackSwipe({
        startX: began.x,
        startY: began.y,
        endX: touch.clientX,
        endY: touch.clientY,
        startedInScrolledRight: began.scrolled,
        cancelled,
        popped: registry.popCount() !== began.pops,
        multiTouch: event.touches.length > 0,
      })
      // At the root there is no entry of ours to go back to, so the system swipe does nothing and this one opens the menu.
      // With a watchman left under a task opened by a push, the system swipe goes back onto it by itself (and from it
      // the root handler opens the menu): two actions on one swipe once ended in a reload of a stale address (5.1.5).
      // A task from a push that waited for this very touch: the capture-phase input watcher (layers.ts) has just laid the
      // watchman and the task's entry; closing the task goes back one, onto the watchman.
      const action = swipeAction(back, { waitedAtStart: began.waited, layers: registry.hasLayers(), guard: registry.hasGuard() })
      if (action === 'close-top') registry.closeTop()
      else if (action === 'open-menu') openRef.current()
    }
    const onCancel = () => {
      cancelled = true
      start = null
    }

    document.addEventListener('touchstart', onStart, { passive: true })
    document.addEventListener('touchend', onEnd, { passive: true })
    document.addEventListener('touchcancel', onCancel, { passive: true })
    return () => {
      offRoot()
      offSettled()
      offNativeRoot()
      document.removeEventListener('touchstart', onStart)
      document.removeEventListener('touchend', onEnd)
      document.removeEventListener('touchcancel', onCancel)
    }
  }, [])
}
