import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { ChatDto, UserDto } from '@task-manager/shared/model'
import { groupChatApi } from '../api/server'
import { ErrorNote, Sheet, useAction } from '../components/ui'
import { Avatar } from '../components/TaskParts'
import { PeoplePicker } from '../components/PeoplePicker'
import { ActionDisclosure } from '../structure/ActionDisclosure'
import { PersonLink } from '../people/PersonLink'
import { fullName } from '../workspace'
import { ChatPanel } from './ChatPanel'
import { SummaryChatPanel } from './SummaryChatPanel'
import { chatTitle, isChatGone, otherPerson } from './groupChats'
import { useLive } from './useLive'
import './chat.css'

interface Props {
  chatId: string
  users: UserDto[]
  me: UserDto
  /** Back to the list. */
  onBack: () => void
}

type Editor = null | 'rename' | 'add'

/** One group or direct chat: the header with who is in it and what the viewer may do, and the messages. */
export function GroupChatView({ chatId, users, me, onBack }: Props) {
  const [chat, setChat] = useState<ChatDto | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [gone, setGone] = useState(false)
  const [editor, setEditor] = useState<Editor>(null)
  const [membersOpen, setMembersOpen] = useState(false)
  const action = useAction()

  const people = useMemo(() => new Map([...users, me].map((user) => [user.id, user])), [users, me])

  const load = useCallback(async () => {
    try {
      setChat(await groupChatApi.get(chatId))
      setLoadError(null)
      setGone(false)
    } catch (error) {
      if (isChatGone(error)) setGone(true)
      else setLoadError(error)
    }
  }, [chatId])

  useEffect(() => {
    setChat(null)
    setGone(false)
    setLoadError(null)
    setEditor(null)
    setMembersOpen(false)
    void load()
  }, [load])

  useLive(
    (event) => {
      if (event.type === 'chat.changed' && event.chatId === chatId && chat?.kind !== 'summaries') void load()
    },
    { onReconnect: () => void load() },
  )

  if (gone) {
    return (
      <div className="chats-gone">
        <p>Этот чат удалён, или вас из него убрали.</p>
        <button type="button" className="btn btn-secondary" onClick={onBack}>
          К списку чатов
        </button>
      </div>
    )
  }
  if (!chat) {
    return (
      <div className="chats-gone">
        {loadError != null ? <ErrorNote error={loadError} /> : <p>Загрузка…</p>}
        <button type="button" className="btn btn-secondary" onClick={onBack}>
          К списку чатов
        </button>
      </div>
    )
  }

  const { allowed } = chat
  const isGroup = chat.kind === 'group'
  const summaries = chat.kind === 'summaries'
  const title = chatTitle(chat, me.id, people)
  const other = otherPerson(chat, me.id, people)
  const members = chat.memberIds.map((id) => people.get(id)).filter((user): user is UserDto => user !== undefined)
  const candidates = users.filter((user) => !user.disabled && user.id !== me.id && !chat.memberIds.includes(user.id))
  const closed = chat.closedAt !== null


  const leave = () =>
    window.confirm('Выйти из чата? Вернуть вас сможет создатель или администратор.') &&
    action.run(async () => {
      await groupChatApi.removeMember(chat.id, me.id)
      onBack()
    })
  const close = () =>
    window.confirm('Закрыть чат? Переписка останется, но писать в него будет нельзя.') &&
    action.run(async () => setChat(await groupChatApi.close(chat.id)))
  const reopen = () => action.run(async () => setChat(await groupChatApi.reopen(chat.id)))
  const destroy = () =>
    window.confirm('Удалить чат? Участники потеряют к нему доступ; администратор сможет его восстановить.') &&
    action.run(async () => {
      await groupChatApi.remove(chat.id)
      onBack()
    })
  const removeMember = (user: UserDto) =>
    window.confirm(`Убрать ${fullName(user)} из чата? Переписка станет ему недоступна, пока его не вернут.`) &&
    action.run(async () => {
      await groupChatApi.removeMember(chat.id, user.id)
      await load()
    })

  return (
    <div className={`chat-page chats-view${summaries ? ' summaries-view' : ''}`}>
      <header className={isGroup ? 'chats-head chats-group-head' : 'chats-head'}>
        <button type="button" className="chats-back" onClick={onBack} aria-label="Ко всем чатам">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        {summaries && <img className="summary-chat-icon" src="/icons/icon-192.png" alt="" width="44" height="44" />}
        {isGroup && <span className="avatar chats-group-icon chats-head-avatar" aria-hidden="true">{title.trim().charAt(0).toUpperCase()}</span>}
        {other && <Avatar user={other} small className="chats-head-avatar" />}
        <div className="chats-head-main">
          <h2 className="chats-title"><span className="chats-title-text" title={title}>{title}</span></h2>
          {closed && <p className="chats-sub">Чат закрыт</p>}
          {summaries && <p className="chats-sub">Личные сообщения · {fullName(me)}</p>}
          {isGroup && !closed && <p className="chats-sub">Участники: {chat.memberIds.length}</p>}
        </div>
        {isGroup && (
          <div className="chats-group-actions">
            <button type="button" className="chats-members-button" aria-label="Участники группы" title="Участники группы" onClick={() => { action.clear(); setMembersOpen(true) }}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="9" cy="8" r="3" /><path d="M3 19v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m1-14a3 3 0 0 1 0 6m5 8v-2a4 4 0 0 0-3-4" />
              </svg>
            </button>
            {(allowed.manage || allowed.leave) && (
              <ActionDisclosure label="Действия группы">
                {allowed.manage && !closed && (
                  <>
                    <button type="button" disabled={action.busy} onClick={() => { action.clear(); setEditor('rename') }}>Переименовать</button>
                    <button type="button" disabled={action.busy} onClick={() => { action.clear(); setEditor('add') }}>Добавить участников</button>
                    <button type="button" disabled={action.busy} onClick={() => void close()}>Закрыть группу</button>
                  </>
                )}
                {allowed.manage && closed && <button type="button" disabled={action.busy} onClick={() => void reopen()}>Открыть снова</button>}
                {allowed.leave && <button type="button" disabled={action.busy} onClick={() => void leave()}>Покинуть группу</button>}
                {allowed.manage && <button type="button" className="record-danger" disabled={action.busy} onClick={() => void destroy()}>Удалить группу</button>}
              </ActionDisclosure>
            )}
          </div>
        )}
      </header>

      {!editor && !membersOpen && <ErrorNote error={action.error} />}

      {isGroup && membersOpen && (
        <Sheet title="Участники группы" caption={title} onClose={() => setMembersOpen(false)}>
          <ErrorNote error={action.error} />
          <ul className="chats-members">
            {members.map((user) => (
              <li key={user.id}>
                <Avatar user={user} small />
                {user.id === me.id ? <span>Вы</span> : <PersonLink user={user} />}
                {user.id === chat.createdBy && <span className="muted"> · создатель</span>}
                {allowed.manage && user.id !== me.id && !closed && (
                  <button type="button" className="chats-remove" aria-label={'Убрать: ' + fullName(user)} disabled={action.busy} onClick={() => void removeMember(user)}>
                    ✕
                  </button>
                )}
              </li>
            ))}
          </ul>
        </Sheet>
      )}

      {isGroup && allowed.manage && !closed && editor && (
        <Sheet title={editor === 'rename' ? 'Переименовать группу' : 'Добавить участников'} onClose={() => setEditor(null)}>
          <ErrorNote error={action.error} />
          {editor === 'rename' ? (
            <RenameForm chat={chat} action={action} onDone={(next) => { setChat(next); setEditor(null) }} onCancel={() => setEditor(null)} />
          ) : (
            <AddMembers chat={chat} candidates={candidates} action={action} onDone={(next) => { setChat(next); setEditor(null) }} onCancel={() => setEditor(null)} />
          )}
        </Sheet>
      )}

      {summaries ? <SummaryChatPanel chatId={chat.id} users={users} me={me} /> : <ChatPanel
        chatKey={chat.id}
        users={users}
        me={me}
        readOnly={!allowed.write}
        readOnlyText={closed ? 'Чат закрыт — только для чтения.' : 'Писать в этот чат нельзя — только чтение.'}
      />}
    </div>
  )
}

type Action = ReturnType<typeof useAction>

function RenameForm({ chat, action, onDone, onCancel }: { chat: ChatDto; action: Action; onDone: (chat: ChatDto) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(chat.title ?? '')
  const [problem, setProblem] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) {
      setProblem('Назовите чат')
      return
    }
    setProblem('')
    await action.run(async () => onDone(await groupChatApi.rename(chat.id, { title: trimmed })))
  }

  return (
    <form className="chats-inline-form" onSubmit={(event) => void submit(event)} noValidate>
      <input className="input" value={title} maxLength={100} autoFocus aria-label="Название чата" onChange={(e) => setTitle(e.target.value)} />
      <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
        Сохранить
      </button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
        Отмена
      </button>
      {problem && (
        <p className="chats-problem" role="alert">
          {problem}
        </p>
      )}
    </form>
  )
}

function AddMembers({
  chat,
  candidates,
  action,
  onDone,
  onCancel,
}: {
  chat: ChatDto
  candidates: UserDto[]
  action: Action
  onDone: (chat: ChatDto) => void
  onCancel: () => void
}) {
  const [ids, setIds] = useState<string[]>([])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (ids.length === 0) return
    await action.run(async () => onDone(await groupChatApi.addMembers(chat.id, { userIds: ids })))
  }

  return (
    <form className="chats-add" onSubmit={(event) => void submit(event)}>
      <PeoplePicker mode="multi" label="Кого добавить" options={candidates} value={ids} onChange={setIds} />
      <div className="panel-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy || ids.length === 0}>
          Добавить
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </form>
  )
}
