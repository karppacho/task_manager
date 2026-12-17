import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MESSAGE_EDIT_WINDOW_MS, type ChatKey, type MessageDto, type UserDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { demoMessages } from '../api/demoMessages'
import { chatApi } from '../api/server'
import { ErrorNote } from '../components/ui'
import { Avatar } from '../components/TaskParts'
import { chatDraftKey } from '../drafts'
import { onTourEnd, tourRunning } from '../help/engine/activity'
import { fullName } from '../workspace'
import { Composer } from './Composer'
import { MessageFiles } from './MessageFiles'
import { SystemMessage } from './SystemMessage'
import { dayKey, formatDayLabel, formatFull, formatTime, renderBody } from './text'
import { useLive } from './useLive'
import './chat.css'

interface Props {
  chatKey: ChatKey
  /** Done task: history only, no composer, no edits. */
  readOnly?: boolean
  /** The note in place of the composer when read-only; a task chat's by default. */
  readOnlyText?: string | null
  /** A fresh, server-authorized view of the reports, including earlier pages. */
  summaryRevision?: number
  /** Directory for names and @mention suggestions; `me` may or may not be in it. */
  users: UserDto[]
  me: UserDto
  /** The chat of a task card: the «Помощь» tours point at its composer (help/tours/task.ts); the chat pages carry no anchors. */
  inTask?: boolean
  /** A common-file source opens the actual message, loading older pages when necessary. */
  focusMessage?: { id: string; request: number } | null
}

/** What a tour points at in the card's chat: the field for a message, or — on a finished task — the note that it is read-only. */
const TASK_CHAT = { composer: { anchor: 'task.composer' }, note: { anchor: 'task.chat-readonly' } } as const

// Consecutive messages of one author within this gap share a header.
const GROUP_GAP_MS = 5 * 60_000
const NEAR_TOP_PX = 80
const NEAR_BOTTOM_PX = 80
const READ_DELAY_MS = 600

const byTime = (a: MessageDto, b: MessageDto) => {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
  if (a.kind === 'manager_summary' && b.kind === 'manager_summary' && a.payload && 'period' in a.payload && b.payload && 'period' in b.payload && a.payload.period !== b.payload.period) {
    return a.payload.period === 'week' ? -1 : 1
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

const summaryDayLabel = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
})

/** Adds or replaces messages by id, oldest first. `insert: false` only replaces ones already shown. */
function upsert(list: MessageDto[], incoming: MessageDto[], insert = true): MessageDto[] {
  const byId = new Map(list.map((m) => [m.id, m]))
  for (const message of incoming) if (insert || byId.has(message.id)) byId.set(message.id, message)
  return [...byId.values()].sort(byTime)
}

/** Re-renders every `ms` so time-bound UI (the 15-minute edit window) stays honest. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ms)
    return () => window.clearInterval(timer)
  }, [ms])
  return now
}

const UNKNOWN: Omit<UserDto, 'id'> = {
  login: '',
  firstName: 'Неизвестный',
  lastName: 'пользователь',
  role: 'member',
  managerId: null,
  jobTitle: '',
  positionId: null,
  unitId: null,
  officeId: null,
  phone: null,
  email: null,
  lastLoginAt: null,
  isAdmin: false,
  disabled: true,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
}

/** A task chat or the general chat: history with paging up, live updates, composer, own-message edits. */
export function ChatPanel({ chatKey, readOnly = false, readOnlyText = 'Задача завершена — чат только для чтения.', summaryRevision, users, me, inTask = false, focusMessage }: Props) {
  const summaries = summaryRevision !== undefined
  const loadMessages = useCallback((before?: string | null) => chatApi.messages(chatKey, before, undefined, summaryRevision), [chatKey, summaryRevision])
  const people = useMemo(() => new Map([...users, me].map((user) => [user.id, user])), [users, me])
  const byLogin = useMemo(() => new Map([...people.values()].map((user) => [user.login, user])), [people])
  const mentionable = useMemo(
    () => [...people.values()].filter((user) => !user.disabled && user.id !== me.id),
    [people, me.id],
  )

  const [messages, setMessages] = useState<MessageDto[]>([])
  const [nextBefore, setNextBefore] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [olderBusy, setOlderBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const now = useNow(30_000)

  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  // Distance from the bottom before older messages were prepended, to keep the view in place.
  const keepFromBottom = useRef<number | null>(null)
  const olderLoading = useRef(false)
  const onScreen = useRef(false)
  const readTimer = useRef<number | undefined>(undefined)
  const paging = useRef({ messages, nextBefore })
  paging.current = { messages, nextBefore }

  // ---------- reading ----------

  const markReadSoon = useCallback(() => {
    if (DEMO) return
    window.clearTimeout(readTimer.current)
    readTimer.current = window.setTimeout(() => {
      if (document.visibilityState !== 'visible' || !onScreen.current) return
      // A «Помощь» tour scrolls the card to its anchors: what it brings into view the person has not read. After the tour a chat
      // still on screen is read as usual (below).
      if (tourRunning()) return
      chatApi.markRead(chatKey).catch(() => {})
    }, READ_DELAY_MS)
  }, [chatKey])

  useEffect(() => onTourEnd(() => onScreen.current && markReadSoon()), [markReadSoon])

  useEffect(() => {
    const el = root.current
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => {
      onScreen.current = entry?.isIntersecting ?? false
      if (onScreen.current) markReadSoon()
    })
    observer.observe(el)
    const onVisible = () => document.visibilityState === 'visible' && markReadSoon()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVisible)
      window.clearTimeout(readTimer.current)
    }
  }, [markReadSoon])

  // ---------- loading ----------

  useEffect(() => {
    let cancelled = false
    setMessages([])
    setNextBefore(null)
    setLoadError(null)
    setActionError(null)
    setEditingId(null)
    setLoading(true)
    stickToBottom.current = true
    if (DEMO) {
      setMessages(demoMessages(chatKey))
      setLoading(false)
      return
    }
    loadMessages().then(
      (page) => {
        if (cancelled) return
        setMessages([...page.messages].sort(byTime))
        setNextBefore(page.nextBefore)
        setLoading(false)
        markReadSoon()
      },
      (error: unknown) => {
        if (cancelled) return
        setLoadError(error)
        setLoading(false)
      },
    )
    return () => {
      cancelled = true
    }
  }, [chatKey, loadMessages, markReadSoon])

  useEffect(() => {
    if (!focusMessage || loading || DEMO) return
    const target = focusMessage.id
    let cancelled = false
    stickToBottom.current = false
    void (async () => {
      setActionError(null)
      let ownsPaging = false
      const visited = new Set<string>()
      try {
        while (olderLoading.current && !cancelled) await new Promise(resolve => setTimeout(resolve, 20))
        if (cancelled) return
        let found = paging.current.messages.some(message => message.id === target)
        let cursor = paging.current.nextBefore
        olderLoading.current = true
        ownsPaging = true
        setOlderBusy(true)
        while (!found && cursor && !visited.has(cursor)) {
          visited.add(cursor)
          const page = await loadMessages(cursor)
          if (cancelled) return
          setMessages(current => upsert(current, page.messages))
          setNextBefore(page.nextBefore)
          found = page.messages.some(message => message.id === target)
          cursor = page.nextBefore
        }
        if (cancelled) return
        if (!found) throw new Error('Сообщение с этим файлом недоступно. Возможно, оно было удалено.')
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        if (cancelled) return
        const message = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target)}"]`)
        message?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        message?.focus({ preventScroll: true })
      } catch (error) {
        if (!cancelled) setActionError(error)
      } finally {
        if (ownsPaging) { olderLoading.current = false; setOlderBusy(false) }
      }
    })()
    return () => { cancelled = true }
    // The chosen source starts one load sequence; its own paging state must not restart it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatKey, focusMessage?.id, focusMessage?.request, loading])

  /** After a dropped connection: pull the newest page again and merge what was missed. */
  const refreshLatest = useCallback(async () => {
    try {
      const page = await loadMessages()
      setMessages((current) => upsert(current, page.messages))
      markReadSoon()
    } catch {
      // The next reconnect or action will show the problem.
    }
  }, [loadMessages, markReadSoon])

  async function loadOlder() {
    if (!nextBefore || olderLoading.current) return
    olderLoading.current = true
    setOlderBusy(true)
    try {
      const page = await loadMessages(nextBefore)
      const el = list.current
      if (el) keepFromBottom.current = el.scrollHeight - el.scrollTop
      setMessages((current) => upsert(current, page.messages))
      setNextBefore(page.nextBefore)
    } catch (error) {
      setActionError(error)
    } finally {
      olderLoading.current = false
      setOlderBusy(false)
    }
  }

  // Keep the reader's place: at the bottom for new messages, in place when history grows above.
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current
      keepFromBottom.current = null
    } else if (stickToBottom.current) {
      const latestDay = summaries ? Array.from(el.getElementsByClassName('chat-day')).at(-1) : null
      if (latestDay) el.scrollTop += latestDay.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientTop - parseFloat(getComputedStyle(el).paddingTop)
      else el.scrollTop = el.scrollHeight
    }
  }, [messages, summaries])

  function onScroll() {
    const el = list.current
    if (!el) return
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
    if (el.scrollTop < NEAR_TOP_PX) void loadOlder()
  }

  // ---------- live ----------

  const connected = useLive(
    (event) => {
      if (summaries) return
      if (event.type !== 'message.created' && event.type !== 'message.updated' && event.type !== 'message.deleted') return
      if (event.message.chatKey !== chatKey) return
      const created = event.type === 'message.created'
      setMessages((current) => upsert(current, [event.message], created))
      if (created && event.message.authorId !== me.id) markReadSoon()
    },
    { onReconnect: () => { if (!summaries) void refreshLatest() } },
  )

  // The socket needs a moment on first open; only a lasting drop is worth a note.
  const [offline, setOffline] = useState(false)
  useEffect(() => {
    if (connected) {
      setOffline(false)
      return
    }
    const timer = window.setTimeout(() => setOffline(true), 4000)
    return () => window.clearTimeout(timer)
  }, [connected])

  // ---------- own messages ----------

  async function send(body: string, attachmentIds: string[]) {
    const message = await chatApi.post(chatKey, { body, attachmentIds })
    stickToBottom.current = true
    setMessages((current) => upsert(current, [message]))
  }

  async function saveEdit(id: string, body: string) {
    const message = await chatApi.edit(id, { body })
    setMessages((current) => upsert(current, [message], false))
    setEditingId(null)
  }

  async function remove(message: MessageDto) {
    if (!window.confirm('Удалить сообщение? Отменить удаление будет нельзя.')) return
    setActionError(null)
    try {
      await chatApi.remove(message.id)
      setMessages((current) => upsert(current, [{ ...message, deleted: true, body: '', mentions: [] }], false))
    } catch (error) {
      setActionError(error)
    }
  }

  const canChange = (message: MessageDto) =>
    !DEMO && !readOnly && !message.deleted && message.authorId === me.id && now - Date.parse(message.createdAt) < MESSAGE_EDIT_WINDOW_MS

  // ---------- render ----------

  const author = (id: string): UserDto => people.get(id) ?? { id, ...UNKNOWN }
  const nowDate = new Date(now)

  return (
    <div className="chat" ref={root}>
      <div className="chat-list" ref={list} onScroll={onScroll} aria-busy={loading} role="log" aria-live="polite">
        {nextBefore && (
          <button type="button" className="chat-older" disabled={olderBusy} onClick={() => void loadOlder()}>
            {olderBusy ? 'Загрузка…' : 'Показать более ранние'}
          </button>
        )}
        {loading && <p className="chat-empty">Загрузка…</p>}
        {loadError != null && <ErrorNote error={loadError} />}
        {!loading && !loadError && !DEMO && messages.length === 0 && (
          <p className="chat-empty">{readOnly ? 'В этом чате не писали.' : 'Сообщений пока нет — напишите первым.'}</p>
        )}
        {messages.map((message, index) => {
          const previous = messages[index - 1]
          const newDay = !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt)
          const day = newDay && (
            <div className="chat-day">
              <span>{summaries ? summaryDayLabel.format(new Date(message.createdAt)).replace(/\sг\.$/, '') : formatDayLabel(message.createdAt, nowDate)}</span>
            </div>
          )
          if (message.authorId === null) {
            return (
              <div key={message.id} className="chat-row" data-message-id={message.id} tabIndex={focusMessage ? -1 : undefined}>
                {day}
                <SystemMessage message={message} people={people} />
              </div>
            )
          }
          const compact =
            !newDay &&
            previous !== undefined &&
            previous.authorId === message.authorId &&
            Date.parse(message.createdAt) - Date.parse(previous.createdAt) < GROUP_GAP_MS
          const user = author(message.authorId)
          const mine = message.authorId === me.id
          const classes = ['chat-msg']
          if (compact) classes.push('is-compact')
          if (mine) classes.push('is-mine')
          if (!message.deleted && message.mentions.includes(me.id)) classes.push('mentions-me')
          return (
            <div key={message.id} className="chat-row" data-message-id={message.id} tabIndex={focusMessage ? -1 : undefined}>
              {day}
              <article className={classes.join(' ')}>
                {compact ? (
                  <time className="chat-msg-side" dateTime={message.createdAt} title={formatFull(message.createdAt)}>
                    {formatTime(message.createdAt)}
                  </time>
                ) : (
                  <Avatar user={user} className="chat-avatar" />
                )}
                <div className="chat-msg-main">
                  {!compact && (
                    <header className="chat-msg-head">
                      <span className="chat-msg-name">{mine ? 'Вы' : fullName(user)}</span>
                      <time className="chat-msg-time" dateTime={message.createdAt} title={formatFull(message.createdAt)}>
                        {formatTime(message.createdAt)}
                      </time>
                    </header>
                  )}
                  {message.deleted ? (
                    <p className="chat-msg-body chat-deleted">Сообщение удалено</p>
                  ) : editingId === message.id ? (
                    <Composer
                      people={mentionable}
                      initial={message.body}
                      submitLabel="Сохранить"
                      autoFocus
                      onSubmit={(body) => saveEdit(message.id, body)}
                      onCancel={() => setEditingId(null)}
                    />
                  ) : (
                    <>
                      {message.body && (
                        <p className="chat-msg-body">
                          {renderBody(message, byLogin, me.id)}
                          {message.via && (
                            <span className="chat-edited" title={`Отправлено через ${message.via}`}>
                              {' '}
                              через {message.via}
                            </span>
                          )}
                          {message.editedAt && (
                            <span className="chat-edited" title={`Изменено ${formatFull(message.editedAt)}`}>
                              {message.via ? ' · ' : ' '}
                              изменено
                            </span>
                          )}
                        </p>
                      )}
                      <MessageFiles files={message.attachments} />
                    </>
                  )}
                </div>
                {canChange(message) && editingId !== message.id && (
                  <div className="chat-msg-actions">
                    <button
                      type="button"
                      className="chat-action"
                      onClick={() => {
                        setActionError(null)
                        setEditingId(message.id)
                      }}
                    >
                      Изменить
                    </button>
                    <button type="button" className="chat-action chat-action-danger" onClick={() => void remove(message)}>
                      Удалить
                    </button>
                  </div>
                )}
              </article>
            </div>
          )
        })}
      </div>
      {actionError != null && (
        <div className="chat-footer-note">
          <ErrorNote error={actionError} />
        </div>
      )}
      {!DEMO && !loading && offline && <p className="chat-offline">Нет связи с сервером — новые сообщения появятся после переподключения.</p>}
      {DEMO ? (
        <p className="chat-readonly">Демонстрационная переписка · только чтение</p>
      ) : readOnly ? (
        readOnlyText && <p className="chat-readonly" data-help={inTask ? TASK_CHAT.note.anchor : undefined}>
          {readOnlyText}
        </p>
      ) : (
        !DEMO && (
          <Composer
            key={chatKey}
            chatKey={chatKey}
            draftKey={chatDraftKey(me.id, chatKey)}
            people={mentionable}
            placeholder="Сообщение"
            submitLabel="Отправить"
            onSubmit={send}
            data-help={inTask ? TASK_CHAT.composer.anchor : undefined}
          />
        )
      )}
    </div>
  )
}
