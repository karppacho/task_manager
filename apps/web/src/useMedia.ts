import { useCallback, useSyncExternalStore } from 'react'

/** The phone layout: the same width as the `max-width: 900px` blocks of styles.css. */
export const PHONE_QUERY = '(max-width: 900px)'

/** Whether a CSS media query matches; follows changes (rotation, a resized window). */
export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia?.(query)
      list?.addEventListener('change', onChange)
      return () => list?.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(subscribe, () => window.matchMedia?.(query).matches === true)
}
