import { useEffect, useState } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { onContentChange } from '../personalData'
import { ChatPanel } from './ChatPanel'
import { subscribeLive } from './useLive'

// Shared GETs at an older revision cannot satisfy a read made after a permission change.
let revision = 0
const nextRevision = () => ++revision

export function observeSummaryAccess(chatId: string, setRevision: (revision: number | null) => void) {
  let pending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    clearTimeout(timer)
    if (!pending || document.visibilityState !== 'visible') return
    timer = setTimeout(() => {
      if (document.visibilityState !== 'visible') return
      pending = false
      setRevision(nextRevision())
    }, 180)
  }
  function invalidate() {
    if (!pending) setRevision(null)
    pending = true
    schedule()
  }
  // Includes task.removed, data.changed, reconnects and invalidations from another tab.
  const stopContent = onContentChange(invalidate)
  const stopLive = subscribeLive(event => {
    if (event.type === 'directory.changed' || event.type === 'tasks.resync' || (event.type === 'chat.changed' && event.chatId === chatId)) invalidate()
  })
  document.addEventListener('visibilitychange', schedule)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', schedule)
    stopContent()
    stopLive()
  }
}

/** Discard all earlier pages and the open task dialog together before reading a newly projected history. */
export function SummaryChatPanel({ chatId, users, me }: { chatId: string; users: UserDto[]; me: UserDto }) {
  const [current, setCurrent] = useState<number | null>(nextRevision)
  useEffect(() => observeSummaryAccess(chatId, setCurrent), [chatId])
  if (current === null) return <div className="chat"><p className="chat-empty" role="status">Загрузка…</p></div>
  return <ChatPanel key={current} chatKey={chatId} summaryRevision={current} users={users} me={me} readOnly readOnlyText={null} />
}
