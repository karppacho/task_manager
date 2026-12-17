import { useCallback, useState } from 'react'

// Screen state in the address (?s=chat&view=list&unit=…), so F5 brings back the same screen and a link
// can be shared. replaceState, not pushState: switching filters must not fill the Back button.

let pendingParams: URLSearchParams | null = null

/** The synchronously updated controls in one user action share a single address change. */
export function batchUrlWrites(action: () => void): void {
  if (pendingParams) return action()
  const params = new URLSearchParams(window.location.search)
  pendingParams = params
  try {
    action()
    replaceQuery(params)
  } finally {
    pendingParams = null
  }
}

/** Current value of a query parameter, including earlier writes in the same batch. */
export function readParam(name: string): string | null {
  return (pendingParams ?? new URLSearchParams(window.location.search)).get(name)
}

/** Merges into the current query: null, undefined or '' removes the parameter; other parameters stay. */
export function writeParams(values: Record<string, string | null | undefined>): void {
  const params = pendingParams ?? new URLSearchParams(window.location.search)
  for (const [name, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === '') params.delete(name)
    else params.set(name, value)
  }
  if (!pendingParams) replaceQuery(params)
}

function replaceQuery(params: URLSearchParams): void {
  const query = params.toString()
  const url = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
  if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(window.history.state, '', url)
  }
}

const APP_LINK_EVENT = 'app-link'

/** Follows an in-app link (`/?task=…`, `/?chat=…`, `/?poll=1`) like one from a push, without a reload. */
export function openAppLink(href: string): void {
  window.dispatchEvent(new CustomEvent<string>(APP_LINK_EVENT, { detail: href }))
}

/** MainScreen listens: every openAppLink call reaches `follow`. Returns the unsubscribe. */
export function onAppLink(follow: (href: string) => void): () => void {
  const listener = (event: Event) => follow((event as CustomEvent<string>).detail)
  window.addEventListener(APP_LINK_EVENT, listener)
  return () => window.removeEventListener(APP_LINK_EVENT, listener)
}

/**
 * A string state mirrored in one query parameter. The fallback is never written, so default screens
 * keep a clean address; `parse` rejects stale or foreign values (then the fallback applies).
 */
export function useUrlState<T extends string>(
  name: string,
  fallback: T,
  parse: (raw: string) => T | null = (raw) => raw as T,
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const raw = readParam(name)
    return (raw === null ? null : parse(raw)) ?? fallback
  })
  const set = useCallback(
    (next: T) => {
      setValue(next)
      writeParams({ [name]: next === fallback ? null : next })
    },
    [name, fallback],
  )
  return [value, set]
}
