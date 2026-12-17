import { useCallback, useEffect, useRef, useState } from 'react'
import { isOtherYear, type NotificationDto, type ReadNotificationsInput } from '@task-manager/shared/model'
import { errorMessage } from '../api/errors'
import { CheckPageButton, ErrorNote, Sheet } from '../components/ui'
import type { Lookup } from '../workspace'
import { DueNotificationAction } from './DueNotificationAction'
import { NotificationReadSnapshot } from './readSnapshot'
import { plural } from '../dates'
import { notificationSource } from './source'
import './notifications.css'
import { contentGeneration, useContentGeneration } from '../personalData'

interface Props {
  unread: number
  lookup: Lookup
  onChanged: () => Promise<void>
  /** Changes on every `notifications.changed`: the first page is reloaded. */
  version: number
  onRead: (input?: ReadNotificationsInput) => Promise<void>
  onOpenTask: (taskId: string) => void
  /** A chat id for a group or direct chat; null for the general chat. */
  onOpenChat: (chatId: string | null) => void
  onSettings: () => void
  onClose: () => void
}

const moscowDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' }) // YYYY-MM-DD

/** «Сегодня», «Вчера», «23 октября»; another year than the current one has its year: «23 октября 2027 г.». */
export function dayLabel(day: string, now: Date = new Date()): string {
  const today = moscowDay(now.toISOString())
  const yesterday = moscowDay(new Date(now.getTime() - 86_400_000).toISOString())
  if (day === today) return 'Сегодня'
  if (day === yesterday) return 'Вчера'
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    ...(isOtherYear(day, today) ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  })
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })

/** The feed in a side sheet: newest first, grouped by day; a click opens the task and reads the item. */
export function NotificationFeed({ unread, version, onRead, onOpenTask, onOpenChat, onSettings, onClose, lookup, onChanged }: Props) {
  const content = useContentGeneration()
  const [items, setItems] = useState<NotificationDto[] | null>(null)
  const [itemsContent, setItemsContent] = useState(content)
  const [nextBefore, setNextBefore] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [olderBusy, setOlderBusy] = useState(false)
  const loadId = useRef(0)
  const reading = useRef<NotificationReadSnapshot | null>(null)
  const [readBusy, setReadBusy] = useState(false)
  const [readError, setReadError] = useState<unknown>(null)

  const loadFirst = useCallback(async () => {
    const id = ++loadId.current, content = contentGeneration()
    const current = () => id === loadId.current && content === contentGeneration()
    try {
      const page = await notificationSource.page()
      if (!current()) return
      setItemsContent(content)
      setItems(page.items)
      setNextBefore(page.nextBefore)
      setError(null)
    } catch (e) {
      if (current()) { setItemsContent(content); setError(e) }
    }
  }, [])

  useEffect(() => {
    setItems(null)
    setError(null)
    setReadError(null); setReadBusy(false); reading.current = null
    setNextBefore(null)
    setOlderBusy(false)
    void loadFirst()
    return () => { loadId.current++ }
  }, [loadFirst, version, content])

  async function loadOlder() {
    if (!nextBefore) return
    const id = loadId.current, content = contentGeneration()
    const current = () => id === loadId.current && content === contentGeneration()
    setOlderBusy(true)
    try {
      const page = await notificationSource.page(nextBefore)
      if (!current()) return
      setItems((current) => [...(current ?? []), ...page.items])
      setNextBefore(page.nextBefore)
    } catch (e) {
      if (current()) setError(e)
    } finally {
      if (current()) setOlderBusy(false)
    }
  }

  function open(item: NotificationDto) {
    if (item.readAt === null) void onRead({ ids: [item.id] }).catch(() => {})
    onClose()
    if (item.taskId) onOpenTask(item.taskId)
    else onOpenChat(item.chatId)
  }

  async function read(ids?: string[]) {
    if (reading.current) return
    const generation = contentGeneration()
    const operation = new NotificationReadSnapshot(ids ?? items?.map(item => item.id) ?? [], generation)
    reading.current = operation; setReadBusy(true); setReadError(null)
    try {
      await onRead(ids ? { ids } : undefined)
      if (operation.owns(reading.current, contentGeneration())) setItems(current => operation.owns(reading.current, contentGeneration()) ? operation.apply(current, new Date().toISOString()) : current)
    } catch (reason) { if (operation.owns(reading.current, contentGeneration())) setReadError(reason) }
    finally { if (reading.current === operation) { reading.current = null; setReadBusy(false) } }
  }

  const shownItems = itemsContent === content ? items : null
  const shownError = itemsContent === content ? error : null
  const hasUnread = shownItems?.some((item) => item.readAt === null) ?? false
  const groups: { day: string; items: NotificationDto[] }[] = []
  for (const item of shownItems ?? []) {
    const day = moscowDay(item.createdAt)
    const last = groups[groups.length - 1]
    if (last?.day === day) last.items.push(item)
    else groups.push({ day, items: [item] })
  }

  return (
    <Sheet title="Уведомления" caption={<p className="feed-head-count">{unread} {plural(unread, ['непрочитанное', 'непрочитанных', 'непрочитанных'])}</p>} onClose={onClose}>
      {/* The two buttons are one box for a «Помощь» tour (the question «Где все уведомления?»): only explained, never tapped. */}
      <div className="feed-actions" data-help="notices.actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={!hasUnread || readBusy} onClick={() => void read()}>
          Прочитать все
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            onClose()
            onSettings()
          }}
        >
          Настройки
        </button>
      </div>
      <ErrorNote error={itemsContent === content ? readError : null} />

      {shownError != null && (
        <div className="error-note" role="alert">
          <p>Не удалось загрузить уведомления. {errorMessage(shownError)}</p>
          <CheckPageButton error={shownError} />
        </div>
      )}
      {shownItems === null && shownError == null && <p className="feed-empty">Загрузка…</p>}
      {shownItems?.length === 0 && (
        <p className="feed-empty" data-help="notices.empty">
          Пока ничего нет. Здесь появятся новые задачи, напоминания о сроках и упоминания.
        </p>
      )}

      {groups.map((group) => (
        <section key={group.day} className="feed-day" aria-label={dayLabel(group.day)}>
          <h3 className="feed-day-title">{dayLabel(group.day)}</h3>
          <ul className="feed-list">
            {group.items.map((item) => (
              <li key={item.id} className={`feed-event${item.readAt === null ? ' is-unread' : ''}`} data-notification-id={item.id}>
                {/* Every row has the anchor: a tour points at the first one on the screen, and never taps it (it opens the task). */}
                <button type="button" className={`feed-item${item.readAt === null ? ' is-unread' : ''}`} data-help="notices.item" onClick={() => open(item)}>
                  <span className="feed-dot" aria-label={item.readAt === null ? 'Не прочитано' : undefined} />
                  <span className="feed-text">
                    <span className="feed-title">{item.title}</span>
                    <span className="feed-body">{item.body}</span>
                  </span>
                  <time className="feed-time" dateTime={item.createdAt}>
                    {timeOf(item.createdAt)}
                  </time>
                </button>
                {item.kind === 'due_request' && item.taskId && item.dueRequestId && <DueNotificationAction item={item} lookup={lookup} onChanged={onChanged} />}
                {item.readAt === null && <button type="button" className="feed-read feed-independent" aria-label="Отметить уведомление прочитанным" disabled={readBusy} onClick={() => void read([item.id])}>Отметить прочитанным</button>}
              </li>
            ))}
          </ul>
        </section>
      ))}

      {nextBefore && (
        <button type="button" className="btn btn-secondary btn-sm feed-older" disabled={olderBusy} onClick={() => void loadOlder()}>
          {olderBusy ? 'Загружаем…' : 'Показать раньше'}
        </button>
      )}
    </Sheet>
  )
}
