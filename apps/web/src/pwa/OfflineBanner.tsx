import { useEffect, useState } from 'react'
import { moscowDay, yearIfOther } from '../dates'
import { API_CACHE, CACHED_AT_HEADER, WORKSPACE_PATH } from './shared'
import { useOnline } from './useOnline'
import { useWorkspaceFreshness } from './freshness'
import './pwa.css'

/** When the cached workspace (what the app shows offline) came from the server. */
export async function workspaceCachedAt(): Promise<Date | null> {
  try {
    if (!('caches' in window)) return null
    const response = await caches.match(WORKSPACE_PATH, { cacheName: API_CACHE })
    const stamp = response?.headers.get(CACHED_AT_HEADER) ?? response?.headers.get('date')
    const date = stamp ? new Date(stamp) : null
    return date && !Number.isNaN(date.getTime()) ? date : null
  } catch {
    return null
  }
}

/** «14:05» today; «27.10, 14:05» another day; «27.10.2026, 14:05» in another year than the current one. */
export function formatStamp(date: Date, now = new Date()): string {
  const timeZone = 'Europe/Moscow'
  const time = date.toLocaleTimeString('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' })
  if (moscowDay(date.toISOString()) === moscowDay(now.toISOString())) return time
  return `${date.toLocaleDateString('ru-RU', { timeZone, day: '2-digit', month: '2-digit', ...yearIfOther(date, now) })}, ${time}`
}

/** Warns about a missing network or an unconfirmed/stale snapshot even while navigator.onLine is true. */
export function OfflineBanner() {
  const online = useOnline()
  const freshness = useWorkspaceFreshness()
  const [cachedAt, setCachedAt] = useState<Date | null>(null)

  useEffect(() => {
    if (online && !freshness.stale) return
    let ignore = false
    void workspaceCachedAt().then((date) => {
      if (!ignore) setCachedAt(date)
    })
    return () => {
      ignore = true
    }
  }, [online, freshness.stale])

  if (online && !freshness.stale) return null
  const stamp = freshness.snapshotAt ?? cachedAt
  const reason = online ? 'Нет связи с сервером' : 'Нет сети'
  return (
    <div className="pwa-offline" role="status">
      <span className="pwa-offline-dot" aria-hidden="true" />
      {stamp ? `${reason} — показаны данные на ${formatStamp(stamp)} МСК` : `${reason} — показаны последние загруженные данные`}
    </div>
  )
}
