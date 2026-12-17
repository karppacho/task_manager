import { useSyncExternalStore } from 'react'
import { API_CACHE, CONTENT_INVALIDATE, CONTENT_INVALIDATED, WORKSPACE_PATH } from './pwa/shared'
import { onSessionEnded, sessionEpoch } from './pwa/session'

// Content invalidation never rotates authentication or changes the outcome of an unrelated mutation.
const STORAGE_KEY = 'tm-removed-tasks'
let epoch = '', generation = 0, remoteRevision = 0, invalidation = 0
let removed = new Set<string>()
let pending: Promise<void> | undefined
let needsPurge = false
const listeners = new Set<() => void>()
const removals = new Set<(ids: readonly string[]) => void>()

function current(): void {
  const next = sessionEpoch()
  if (next === epoch) return
  epoch = next; removed = new Set(); remoteRevision = 0; needsPurge = false; pending = undefined; generation++
  try {
    const saved = JSON.parse(globalThis.sessionStorage?.getItem(STORAGE_KEY) ?? 'null') as { epoch?: string; ids?: string[] } | null
    if (saved?.epoch === epoch && Array.isArray(saved.ids)) removed = new Set(saved.ids)
    else globalThis.sessionStorage?.removeItem(STORAGE_KEY)
  } catch { /* Personal storage can be unavailable. */ }
}
function changed(): void { generation++; for (const listener of [...listeners]) listener() }
export function contentGeneration(): number { current(); return generation }
export function taskWasRemoved(id: string): boolean { current(); return removed.has(id.toLowerCase()) }
export function onContentChange(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useContentGeneration = (): number => useSyncExternalStore(onContentChange, contentGeneration)
export function onTaskUnavailable(listener: (ids: readonly string[]) => void): () => void { removals.add(listener); return () => { removals.delete(listener) } }

async function purge(expectedEpoch: string): Promise<void> {
  const worker = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker?.controller
  if (!worker) {
    if (typeof caches !== 'undefined') await (await caches.open(API_CACHE)).delete(WORKSPACE_PATH)
    return
  }
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => { channel.port1.close(); reject(new TypeError('Не удалось обновить сохранённые данные. Повторите запрос.')) }, 2000)
    channel.port1.onmessage = (event: MessageEvent) => {
      clearTimeout(timer); channel.port1.close()
      if (event.data?.epoch === expectedEpoch && event.data?.accepted === true) resolve()
      else reject(new TypeError('Сохранённые данные изменились. Повторите запрос.'))
    }
    worker.postMessage({ type: CONTENT_INVALIDATE, epoch: expectedEpoch }, [channel.port2])
  })
}

/** Before any new protected read: purge is acknowledged, or reads fail closed and retry on the next attempt. */
export async function contentReady(): Promise<void> {
  current()
  if (!needsPurge) return
  if (!pending) {
    const expected = epoch
    const version = invalidation
    const work = purge(expected).then(() => { if (epoch === expected && version === invalidation) needsPurge = false })
    pending = work
    void work.finally(() => { if (pending === work) pending = undefined }).catch(() => {})
  }
  await pending
  if (needsPurge) await contentReady()
}

/** Normal visibility loss is transient. Only a permanent event/receipt remembers IDs for this authentication epoch. */
export function invalidateContent(ids: readonly string[] = [], permanent = false): void {
  current()
  const normalized = ids.map((id) => id.toLowerCase())
  if (permanent) {
    for (const id of normalized) removed.add(id)
    try { globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify({ epoch, ids: [...removed] })) } catch { /* No persistence. */ }
  }
  if (permanent) for (const listener of [...removals]) listener(normalized)
  needsPurge = true
  invalidation++
  changed()
  void contentReady().catch(() => {})
}

if (typeof navigator !== 'undefined') navigator.serviceWorker?.addEventListener?.('message', (event: MessageEvent) => {
  current()
  if (event.data?.type !== CONTENT_INVALIDATED || event.data.epoch !== epoch || typeof event.data.revision !== 'number' || event.data.revision <= remoteRevision) return
  remoteRevision = event.data.revision
  changed()
})
onSessionEnded(() => {
  removed.clear(); needsPurge = false; pending = undefined
  try { globalThis.sessionStorage?.removeItem(STORAGE_KEY) } catch { /* No storage. */ }
  changed()
})
