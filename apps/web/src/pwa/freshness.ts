import { useSyncExternalStore } from 'react'
import { CACHED_AT_HEADER } from './shared'

export interface WorkspaceFreshness {
  stale: boolean
  snapshotAt: Date | null
}
let current: WorkspaceFreshness = { stale: false, snapshotAt: null }
const listeners = new Set<() => void>()
const snapshots = new WeakMap<object, { headers: Headers; receivedAt: Date }>()
function update(next: WorkspaceFreshness): void {
  current = next
  for (const listener of listeners) listener()
}

/** A live socket opening does not prove the displayed snapshot is current. Only a successful network snapshot does. */
export function workspaceReceived(response: Pick<Response, 'headers'>, receivedAt = new Date()): void {
  const cachedAt = response.headers.get(CACHED_AT_HEADER)
  const stamp = cachedAt ? new Date(cachedAt) : receivedAt
  update({ stale: cachedAt !== null, snapshotAt: Number.isNaN(stamp.getTime()) ? current.snapshotAt : stamp })
}

/** Keep response metadata until MainScreen accepts this particular load; a slower superseded request cannot change its banner. */
export function rememberWorkspaceResponse(value: unknown, response: Pick<Response, 'headers'>): void {
  if (typeof value === 'object' && value !== null) snapshots.set(value, { headers: response.headers, receivedAt: new Date() })
}

export function acceptWorkspaceResponse(value: object): void {
  const snapshot = snapshots.get(value)
  if (snapshot) workspaceReceived(snapshot, snapshot.receivedAt)
}

export function workspaceStale(): void {
  if (!current.stale) update({ ...current, stale: true })
}

export function clearWorkspaceFreshness(): void {
  update({ stale: false, snapshotAt: null })
}

export function workspaceFreshness(): WorkspaceFreshness { return current }
export function useWorkspaceFreshness(): WorkspaceFreshness {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, workspaceFreshness, workspaceFreshness)
}
