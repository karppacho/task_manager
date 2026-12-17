import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReadNotificationsInput } from '@task-manager/shared/model'
import { useLive } from '../chat'
import { notificationSource } from './source'
import { contentGeneration, useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { ForegroundRefresh } from '../pwa/foregroundRefresh'

// A burst of events (a change and its read mark) costs one refetch.
const DEBOUNCE_MS = 300

export interface NotificationsState {
  /** Unread items in the feed. */
  unread: number
  /** Bumps on every `notifications.changed`, so an open feed knows to reload. */
  version: number
  read: (input?: ReadNotificationsInput) => Promise<void>
}

/** The number on the app icon (installed app; iOS 16.4+, Chrome, Edge). */
function setAppBadge(count: number): void {
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
  const done = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.()
  done?.catch(() => {})
}

/**
 * Unread count for the bell: loaded once, then refetched on `notifications.changed`, on reconnect
 * and when the tab is shown again (like chat/useUnread).
 */
export function useNotifications(): NotificationsState {
  const content = useContentGeneration()
  const [unread, setUnread] = useState(0)
  const [version, setVersion] = useState(0)
  const timer = useRef<number | undefined>(undefined)

  const [reads] = useState(() => new ForegroundRefresh(
    () => notificationSource.unread(),
    (count) => {
      setUnread(count)
      setAppBadge(count)
    },
    () => `${sessionRevision()}|${contentGeneration()}`,
  ))

  const schedule = useCallback(() => {
    window.clearTimeout(timer.current)
    if (document.visibilityState !== 'visible') return
    timer.current = window.setTimeout(() => void reads.refresh(), DEBOUNCE_MS)
  }, [reads])
  useEffect(() => { reads.reset(); setUnread(0); setAppBadge(0); setVersion((v) => v + 1); schedule() }, [content, reads, schedule])

  useEffect(() => {
    reads.resume()
    const onVisible = () => {
      window.clearTimeout(timer.current)
      if (document.visibilityState === 'visible') schedule()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.clearTimeout(timer.current)
      reads.pause()
    }
  }, [reads, schedule])

  useLive(
    (event) => {
      if (event.type !== 'notifications.changed') return
      setVersion((v) => v + 1)
      schedule()
    },
  )

  const read = useCallback(
    async (input: ReadNotificationsInput = {}) => {
      try {
        await notificationSource.read(input)
      } finally {
        // The server's notifications.changed also comes, but the demo has none.
        await reads.refresh()
      }
    },
    [reads],
  )

  return { unread, version, read }
}
