import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { hasRight, HELP_CATALOG, type ChatDto, type UserDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { demoRooms } from '../api/demoMessages'
import { ChatPanel } from './ChatPanel'
import { groupChatApi } from '../api/server'
import { PeoplePicker } from '../components/PeoplePicker'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { ErrorNote, Field, Sheet, useAction } from '../components/ui'
import { useLayer } from '../nav'
import { fullName, type Lookup } from '../workspace'
import { DailyReportsChat } from './DailyReportsChat'
import { DailyReportsRow } from './DailyReportsRow'
import { DAILY_REPORTS_CHAT, DAILY_REPORTS_TITLE } from './dailyReportsApi'
import { GroupChatView } from './GroupChatView'
import { chatTitle, directChatCandidates, lastMessagePreview, otherPerson } from './groupChats'
import { useLive } from './useLive'
import './chat.css'

interface Props {
  users: UserDto[]
  units: Lookup['units']
  me: UserDto
  /** The open chat (from the address), or null for the list. */
  chatId: string | null
  onOpen: (chatId: string | null) => void
  /** Unread counters by chat id (UnreadDto.chats). */
  unread: Record<string, number>
}

/** The «Чаты» section: group and direct chats of the viewer; an open chat replaces the list. */
export function ChatsPage({ users, units, me, chatId, onOpen, unread }: Props) {
  // An open chat is a layer: Back returns to the list (the «←» button does the same).
  const closeChat = useCallback(() => onOpen(null), [onOpen])
  useLayer(chatId !== null, closeChat)
  if (DEMO) return <DemoChats users={users} me={me} chatId={chatId} onOpen={onOpen} />
  return (
    <div className="personal-chats">
      <Head />
      <div className={chatId ? 'personal-chats-layout is-chat-open' : 'personal-chats-layout'}>
        <ChatList users={users} units={units} me={me} onOpen={onOpen} unread={unread} chatId={chatId} />
        <section className="personal-chats-room" aria-label="Открытый чат">
          {chatId === DAILY_REPORTS_CHAT ? <DailyReportsChat key={me.id} me={me} onBack={closeChat} />
            : chatId ? <GroupChatView key={chatId} chatId={chatId} users={users} me={me} onBack={closeChat} />
            : <p className="chats-empty">Выберите чат или напишите коллеге.</p>}
        </section>
      </div>
    </div>
  )
}

function DemoChats({ users, me, chatId, onOpen }: Pick<Props, 'users' | 'me' | 'chatId' | 'onOpen'>) {
  const rooms = demoRooms.filter(room => !room.contact || room.contact === me.id || me.role === 'owner').map(room => {
    const other = room.contact && users.find(user => user.id === (me.role === 'owner' ? room.contact : 'owner'))
    const title = other ? fullName(other) : room.title
    return { ...room, title, other }
  })
  const current = rooms.find(room => room.id === chatId)
  return <div className="personal-chats">
    <Head />
    <div className={current ? 'personal-chats-layout is-chat-open' : 'personal-chats-layout'}>
      <section className="chats-page personal-chats-list" aria-label="Список личных чатов">
        <ul className="chats-list chats-inbox">
          {rooms.map(room => <li key={room.id} className={room === current ? 'personal-chats-current' : undefined}>
            <PersonActionRow className="chats-row" label={`Открыть чат: ${room.title}`} onSelect={() => onOpen(room.id)}>
              {room.other ? <Avatar user={room.other} /> : <span className="avatar chats-group-icon" aria-hidden="true">{room.title[0]}</span>}
              <span className="chats-row-text">
                <span className="chats-row-title"><span className="personal-chats-row-name">{room.title}</span></span>
                <span className="chats-row-preview">{room.messages.at(-1)?.[1]}</span>
              </span>
            </PersonActionRow>
          </li>)}
        </ul>
      </section>
      <section className="personal-chats-room" aria-label="Открытый чат">
        {current ? <div className="chat-page chats-view">
          <header className="chats-head">
            <button type="button" className="chats-back" onClick={() => onOpen(null)} aria-label="Ко всем чатам">←</button>
            <h2 className="chats-title">{current.title}</h2>
          </header>
          <ChatPanel key={current.id} chatKey={current.id} users={users} me={me} readOnly />
        </div> : <p className="chats-empty">Выберите переписку команды фестиваля.</p>}
      </section>
    </div>
  </div>
}

function Head() {
  return (
    <header className="page-head">
      <div className="page-head-title">
        <h1>Личные <span className="marker">чаты</span></h1>
      </div>
    </header>
  )
}

const directChatHelp = HELP_CATALOG.find(question => question.id === 'people-write')!

function ChatList({ users, units, me, onOpen, unread, chatId }: Props) {
  const [chats, setChats] = useState<ChatDto[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [sheet, setSheet] = useState<'group' | 'direct' | 'help' | null>(null)
  const directTrigger = useRef<HTMLButtonElement>(null)
  const previousSheet = useRef(sheet)
  useLayoutEffect(() => {
    if (previousSheet.current === 'direct' && sheet === null) directTrigger.current?.focus({ preventScroll: true })
    previousSheet.current = sheet
  }, [sheet])
  const [showDeleted, setShowDeleted] = useState(false)
  const [query, setQuery] = useState('')
  const people = useMemo(() => new Map([...users, me].map((user) => [user.id, user])), [users, me])

  const load = useCallback(async () => {
    try {
      setChats(await groupChatApi.list())
      setError(null)
    } catch (e) {
      setError(e)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useLive((event) => event.type === 'chat.changed' && void load(), { onReconnect: () => void load() })

  const searchTerm = query.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е')
  const includes = (title: string) => title.toLocaleLowerCase('ru').replaceAll('ё', 'е').includes(searchTerm)
  const visibleChats = chats?.filter((chat) => includes(chatTitle(chat, me.id, people)))
  const showReports = includes(DAILY_REPORTS_TITLE)

  return (
    <section className="chats-page personal-chats-list" aria-label="Список личных чатов">
      <div className="personal-chats-toolbar">
        {showDeleted ? (
          <button type="button" className="btn btn-secondary" onClick={() => setShowDeleted(false)}>Назад к чатам</button>
        ) : (
          <>
            <div className="personal-chats-create">
              <button type="button" className="btn btn-primary" ref={directTrigger} onClick={() => setSheet('direct')}>Написать коллеге</button>
              <button type="button" className="btn btn-secondary" data-help="chats.new-group" onClick={() => setSheet('group')}>Новая группа</button>
            </div>
            <label className="search personal-chats-search">
              <SearchIcon />
              <input type="search" aria-label="Поиск по чатам" placeholder="Поиск по чатам" value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
          </>
        )}
      </div>

      <div className="personal-chats-scroll">
      {showDeleted ? (
        <DeletedChats people={people} meId={me.id} onRestored={load} />
      ) : (
        <>
          {error != null && <ErrorNote error={error} />}
          {chats === null && error == null && <p className="chats-empty">Загрузка…</p>}
            <ul className="chats-list chats-inbox">
              {showReports && <DailyReportsRow key={me.id} onOpen={() => onOpen(DAILY_REPORTS_CHAT)} />}
              {visibleChats?.map((chat) => {
                const title = chatTitle(chat, me.id, people)
                const other = otherPerson(chat, me.id, people)
                const count = unread[chat.id] ?? 0
                return (
                  <li key={chat.id} className={chat.id === chatId ? 'personal-chats-current' : undefined}>
                    <PersonActionRow className={`chats-row${count > 0 ? ' is-unread' : ''}`} label={`Открыть чат: ${title}${count ? ', непрочитанных: ' + count : ''}`} onSelect={() => onOpen(chat.id)}>
                      {chat.kind === 'summaries' ? <img className="summary-chat-icon" src="/icons/icon-192.png" alt="" width="44" height="44" />
                        : other ? <Avatar user={other} /> : <span className="avatar chats-group-icon" aria-hidden="true">{(chat.title ?? '?').trim().charAt(0).toUpperCase()}</span>}
                      <span className="chats-row-text">
                        <span className="chats-row-title">
                          <span className="personal-chats-row-name">{title}</span>
                          {chat.closedAt && <span className="tag tag-cancelled">закрыт</span>}
                        </span>
                        <span className="chats-row-preview">{lastMessagePreview(chat, me.id, people)}</span>
                      </span>
                      {count > 0 && (
                        <span className="chats-count" aria-label={`Непрочитанных: ${count}`}>
                          {count}
                        </span>
                      )}
                    </PersonActionRow>
                  </li>
                )
              })}
            </ul>
          {!showReports && visibleChats?.length === 0 && <p className="chats-empty">Чаты не найдены.</p>}
          <button type="button" className="link-button chats-direct-help" onClick={() => setSheet('help')}>{directChatHelp.question}</button>
        </>
      )}

      </div>

      {!showDeleted && hasRight(me, 'manage_groups') && (
        <footer className="personal-chats-footer">
          <button type="button" className="link-button" data-help="chats.deleted" onClick={() => setShowDeleted(true)}>Удалённые чаты</button>
        </footer>
      )}

      {sheet === 'group' && (
        <Sheet title="Новая группа" onClose={() => setSheet(null)}>
          <NewGroupForm
            candidates={users.filter((user) => !user.disabled && user.id !== me.id)}
            onCancel={() => setSheet(null)}
            onCreated={(chat) => {
              setSheet(null)
              void load()
              onOpen(chat.id)
            }}
          />
        </Sheet>
      )}
      {sheet === 'direct' && <Sheet title="Написать коллеге" onClose={() => setSheet(null)}>
        <DirectChatPicker users={users} units={units} meId={me.id} chats={chats} onOpen={(id) => { setSheet(null); onOpen(id) }} />
      </Sheet>}
      {sheet === 'help' && <Sheet title={directChatHelp.question} onClose={() => setSheet(null)}><p>{directChatHelp.answer}</p></Sheet>}
    </section>
  )
}

function SearchIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
    <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
  </svg>
}

function DirectChatPicker({ users, units, meId, chats, onOpen }: Pick<Props, 'users' | 'units'> & {
  meId: string; chats: ChatDto[] | null; onOpen: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const opening = useRef(false)
  const mounted = useRef(false)
  const search = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    mounted.current = true
    // Native showModal() runs after mount and selects the element with the autofocus attribute.
    if (search.current) search.current.autofocus = true
    return () => { mounted.current = false }
  }, [])
  const candidates = useMemo(() => directChatCandidates(users, units, meId, query), [users, units, meId, query])
  async function select(userId: string) {
    if (opening.current) return
    opening.current = true
    const existing = chats?.find(chat => chat.kind === 'direct' && chat.memberIds.includes(meId) && chat.memberIds.includes(userId))
    if (existing) { onOpen(existing.id); return }
    setPending(true)
    setError(null)
    try {
      const chat = await groupChatApi.direct(userId)
      if (mounted.current) onOpen(chat.id)
    } catch (cause) {
      if (mounted.current) setError(cause)
    } finally {
      if (mounted.current) { opening.current = false; setPending(false) }
    }
  }
  return <div className="chats-direct-picker">
    <label className="search personal-chats-search"><SearchIcon /><input type="search" ref={search} aria-label="Найти коллегу" placeholder="Имя, должность или отдел"
      value={query} onChange={event => { setQuery(event.target.value); setError(null) }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        // Chrome otherwise consumes the first Escape to clear a nonempty search field.
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.closest('dialog')?.close()
      }} /></label>
    <ErrorNote error={error} />
    {pending && <p role="status">Открываем чат…</p>}
    <fieldset className="chats-direct-choices" disabled={pending} aria-label="Коллеги">
      <ul className="chats-list">{candidates.map(user => {
        const detail = [user.jobTitle, user.unitId && units.get(user.unitId)?.name].filter(Boolean).join(' · ')
        return <li key={user.id}>
          <PersonActionRow className="chats-row" label={`Написать: ${fullName(user)}`} title={detail || undefined} onSelect={() => void select(user.id)}>
            <Avatar user={user} />
            <span className="chats-row-text"><span className="chats-row-title">{fullName(user)}</span>
              {detail && <span className="chats-row-preview">{detail}</span>}</span>
          </PersonActionRow>
        </li>
      })}</ul>
    </fieldset>
    {!candidates.length && <p className="chats-empty" role="status">Коллеги не найдены.</p>}
  </div>
}

function NewGroupForm({ candidates, onCreated, onCancel }: { candidates: UserDto[]; onCreated: (chat: ChatDto) => void; onCancel: () => void }) {
  const [title, setTitle] = useState('')
  const [memberIds, setMemberIds] = useState<string[]>([])
  const [problem, setProblem] = useState('')
  const action = useAction()

  async function submit(event: FormEvent) {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) {
      setProblem('Назовите чат')
      return
    }
    setProblem('')
    await action.run(async () => onCreated(await groupChatApi.create({ title: trimmed, memberIds })))
  }

  return (
    <form className="chats-new" onSubmit={(event) => void submit(event)} noValidate>
      <Field label="Название" hint={problem ? <span className="chats-problem" role="alert">{problem}</span> : undefined}>
        <input className="input" value={title} maxLength={100} autoFocus onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <PeoplePicker mode="multi" label="Участники" options={candidates} value={memberIds} onChange={setMemberIds} placeholder="Кого позвать в чат" />
      <ErrorNote error={action.error} />
      <div className="panel-actions">
        <button type="submit" className="btn btn-primary" disabled={action.busy}>
          Создать
        </button>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </form>
  )
}

const formatDate = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' })

/** Holders of right 8 (administrators too): deleted groups (no messages shown) with «Восстановить». */
function DeletedChats({ people, meId, onRestored }: { people: Map<string, UserDto>; meId: string; onRestored: () => Promise<void> }) {
  const [chats, setChats] = useState<ChatDto[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const action = useAction()

  const load = useCallback(async () => {
    try {
      setChats(await groupChatApi.deleted())
      setError(null)
    } catch (e) {
      setError(e)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function restore(chat: ChatDto) {
    if (await action.run(async () => void (await groupChatApi.restore(chat.id)))) {
      await Promise.all([load(), onRestored()])
    }
  }

  return (
    <>
      {error != null && <ErrorNote error={error} />}
      <ErrorNote error={action.error} />
      {chats === null && error == null && <p className="chats-empty">Загрузка…</p>}
      {chats?.length === 0 && <p className="chats-empty">Удалённых чатов нет.</p>}
      {chats && chats.length > 0 && (
        <ul className="chats-list">
          {chats.map((chat) => {
            const creator = people.get(chat.createdBy)
            return (
              <li key={chat.id} className="chats-row chats-row-deleted">
                <span className="chats-row-text">
                  <span className="chats-row-title">{chatTitle(chat, meId, people)}</span>
                  <span className="chats-row-preview">
                    {creator ? `Создатель: ${fullName(creator)}` : ''}
                    {chat.deletedAt ? ` · удалён ${formatDate(chat.deletedAt)}` : ''}
                  </span>
                </span>
                <button type="button" className="btn btn-secondary btn-sm chats-restore" disabled={action.busy} onClick={() => void restore(chat)}>
                  Восстановить
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}
