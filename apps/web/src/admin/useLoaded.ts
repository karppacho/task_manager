import { useCallback, useEffect, useRef, useState } from 'react'

export interface Loaded<T> {
  /** Null until the first answer. */
  data: T | null
  /** The last request failed (the data from before stays). */
  error: unknown
  /** Asks again; what is on screen stays until the answer comes. */
  reload: () => Promise<void>
}

/** Fetches on mount and on `reload()`. An answer to an older request never replaces the answer to a newer one. */
export function useLoaded<T>(load: () => Promise<T>): Loaded<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<unknown>(null)
  const latest = useRef(load)
  const sequence = useRef(0)
  useEffect(() => {
    latest.current = load
  })

  const reload = useCallback(async () => {
    const mine = ++sequence.current
    try {
      const next = await latest.current()
      if (mine !== sequence.current) return
      setData(next)
      setError(null)
    } catch (caught) {
      if (mine === sequence.current) setError(caught)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  return { data, error, reload }
}
