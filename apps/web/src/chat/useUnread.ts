import { useCallback, useEffect, useRef, useState } from 'react'
import type { UnreadDto, WsEvent } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { chatApi } from '../api/server'
import { useLive } from './useLive'
import { contentGeneration, useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { ForegroundRefresh } from '../pwa/foregroundRefresh'

const EMPTY: UnreadDto = { general: 0, tasks: {}, chats: {} }
// Several events often arrive together (a post and its read marker); one refetch covers them.
const DEBOUNCE_MS = 300

/** Sum of every unread counter, e.g. for a tab title or an app badge. */
export function unreadTotal(unread: UnreadDto): number {
  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((total, n) => total + n, 0)
  return unread.general + sum(unread.tasks) + sum(unread.chats)
}

/**
 * Whether a live event can change the counters. The chats do it: a message came or went, a read mark, a group or direct chat. So do the
 * events that change which task chats the person sees — a task that left them, a command to load the list again, the directory — since
 * only the chats of visible tasks count. A task that merely changed does not, and it is the most frequent event there is; nor do an
 * edited message and the bell.
 */
export function movesUnread(event: WsEvent): boolean {
  switch (event.type) {
    case 'message.created':
    case 'message.deleted':
    case 'chat.read':
    case 'chat.changed':
    case 'task.removed':
    case 'tasks.resync':
    case 'directory.changed':
      return true
    default:
      return false
  }
}

/**
 * Unread counters for the sidebar: the general chat and each visible task chat with something new.
 * Refetched on live chat events (movesUnread), on reconnect and when the tab becomes visible again.
 */
export function useUnread(): UnreadDto {
  const content = useContentGeneration()
  const [unread, setUnread] = useState<UnreadDto>(EMPTY)
  const timer = useRef<number | undefined>(undefined)

  const [reads] = useState(() => new ForegroundRefresh(
    () => DEMO ? Promise.resolve(EMPTY) : chatApi.unread(), setUnread,
    () => `${sessionRevision()}|${contentGeneration()}`,
  ))

  const schedule = useCallback(() => {
    window.clearTimeout(timer.current)
    if (document.visibilityState !== 'visible') return
    timer.current = window.setTimeout(() => void reads.refresh(), DEBOUNCE_MS)
  }, [reads])
  useEffect(() => { reads.reset(); setUnread(EMPTY); schedule() }, [content, reads, schedule])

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
      if (movesUnread(event)) schedule()
    },
  )

  return unread
}
