import { useCallback, useEffect, useRef, useState } from 'react'
import { layers } from './layers'

/**
 * `count` stacked layers owned by one component (a task card plus the tasks opened from it is `trail + 1`).
 * `closeTo(n)` is called when Back closes layers from outside: afterwards `n` of them must remain open.
 * If the owner keeps them open anyway they are registered again.
 * Returns `raise`: puts these layers back on top of the ones opened after them (layers.ts).
 */
export function useLayers(count: number, closeTo: (remaining: number) => void): () => void {
  const [owner] = useState(() => ({}))
  const closeRef = useRef(closeTo)
  useEffect(() => {
    closeRef.current = closeTo
  })
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    layers().sync(owner, count, (index) => {
      closeRef.current(index)
      setRevision((value) => value + 1)
    })
  }, [owner, count, revision])

  useEffect(() => () => layers().sync(owner, 0, () => {}), [owner])

  return useCallback(() => layers().raise(owner), [owner])
}

/** One layer: while `open`, Back (and the swipe) calls `close`. Returns `raise` (useLayers). */
export function useLayer(open: boolean, close: () => void): () => void {
  return useLayers(open ? 1 : 0, close)
}

/** Closes the topmost layer; false when none is open. For a dialog's `cancel` event (Esc, Android's system Back). */
export function closeTopLayer(): boolean {
  return layers().closeTop()
}

/** Closes every layer before following a link. */
export function closeAllLayers(): void {
  layers().closeAll()
}
