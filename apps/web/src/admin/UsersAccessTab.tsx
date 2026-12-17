import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { hasRight, type PendingInviteDto, type WorkspaceDto } from '@task-manager/shared/model'
import { Avatar } from '../components/TaskParts'
import { ErrorNote, formatMoment } from '../components/ui'
import { useLayer } from '../nav'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { onContentChange } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { fullName } from '../workspace'
import type { TabProps } from './tabs'
import { usersAccessApi, type UsersAccessClient } from './usersAccessApi'
import { UsersAccessFlow, usersAccessAuthority } from './usersAccessFlow'
import { accessLevel, accessLevelLabel, accessOptions, accessStatus, accessStatusLabel, mayCreateInvite, type AccessCommand, type AccessData, type AccessRow } from './usersAccessModel'
import { UsersAccessDialog } from './UsersAccessDialog'
import './users-access.css'

interface MenuTarget { userId: string; inviteId?: string; anchor: HTMLButtonElement }
const sessionAuthority = () => sessionRevision().split('|')[0]!
export function UsersAccessTab({ workspace, viewer, onChanged, client = usersAccessApi }: TabProps & { workspace: WorkspaceDto; client?: UsersAccessClient }) {
  const changed = useRef(onChanged)
  changed.current = onChanged
  const session = useSyncExternalStore(onContentChange, sessionAuthority)
  const flow = useMemo(() => new UsersAccessFlow(client, viewer.id, () => changed.current(), sessionAuthority), [client, viewer.id, session])
  const stored = useSyncExternalStore(flow.subscribe, flow.getSnapshot)
  const authority = usersAccessAuthority(viewer)
  // Hide previous authority's private state during render, before the refresh effect runs.
  const state = stored.context === authority ? stored : {
    phase: 'loading' as const,
    dialog: stored.dialog?.command.action === 'ownership' && !viewer.disabled ? stored.dialog : undefined,
  }
  const [view, setView] = useState<'users' | 'invites'>('users')
  const [search, setSearch] = useState('')
  const [level, setLevel] = useState('all')
  const [status, setStatus] = useState('all')
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  useEffect(() => () => flow.close(), [flow])
  useEffect(() => { closeMenu(); void flow.open(authority) }, [flow, workspace, authority, closeMenu])
  const data = state.data
  const canInvite = data ? hasRight(data.viewer, 'invite') : false
  const currentView = canInvite ? view : 'users'
  const openEmployee = useOpenEmployee()
  const found = data?.rows.filter(row => {
    const user = row.user
    if (!`${fullName(user)} ${user.login} ${user.jobTitle}`.toLocaleLowerCase('ru').includes(search.trim().toLocaleLowerCase('ru'))) return false
    if (currentView === 'invites') return data.invites.some(invite => invite.userId === user.id)
    return (level === 'all' || level === accessLevel(user)) && (status === 'all' || status === accessStatus(row))
  }) ?? []
  const invites = data?.invites.filter(invite => found.some(row => row.user.id === invite.userId)) ?? []
  function showMenu(userId: string, anchor: HTMLButtonElement, inviteId?: string) { setMenu({ userId, inviteId, anchor }) }
  function choose(command: AccessCommand) { closeMenu(); void flow.prepare(command) }
  const menuRow = data?.rows.find(row => row.user.id === menu?.userId)
  return <>
    <section className="card users-access" data-state={state.phase} data-view={currentView} data-help="admin.users-intro">
      <div className="ua-section-head">
        <div><h2>Пользователи и доступ</h2><p>Учётные записи, вход и приглашения сотрудников.</p></div>
        {data && mayCreateInvite(data) && <button className="btn btn-primary" data-action="invite" onClick={() => choose({ action: 'invite' })}>Пригласить сотрудника</button>}
      </div>
      {state.phase === 'loading' && <p className="muted" role="status">Проверяем текущий доступ и загружаем реестр…</p>}
      {state.phase === 'forbidden' && <div className="ua-notice ua-warning" role="alert">Доступ к реестру изменился. Сохранённые сведения скрыты. Обновите данные и проверьте свои полномочия.<button className="text-button" onClick={() => void flow.changedExternally().catch(() => {})}>Обновить данные</button></div>}
      {state.phase === 'error' && <><ErrorNote error={state.error} /><button className="btn btn-secondary" onClick={() => void flow.load()}>Обновить реестр</button></>}
      {data && <>
        <div className={`ua-access-note${data.viewer.role !== 'owner' && !data.viewer.isAdmin ? ' ua-delegated' : ''}`}>
          {data.viewer.role !== 'owner' && !data.viewer.isAdmin
            ? 'У вас отдельные права; это не статус администратора. Доступные действия зависят от выданных прав. Управление входом действующих сотрудников и сброс сессий требуют статуса администратора.'
            : 'Уровень доступа отделён от должности. Статус администратора сам по себе не даёт права принимать результат задачи.'}
        </div>
        <div className="segmented ua-views" role="group" aria-label="Реестр">
          <button className={currentView === 'users' ? 'is-active' : ''} aria-pressed={currentView === 'users'} onClick={() => { closeMenu(); setView('users') }}>Пользователи <span>{data.rows.length}</span></button>
          {canInvite && <button className={currentView === 'invites' ? 'is-active' : ''} aria-pressed={currentView === 'invites'} onClick={() => { closeMenu(); setView('invites') }}>Ожидают регистрации <span>{data.invites.length}</span></button>}
        </div>
        <div className="ua-filters">
          <label className="ua-search"><span aria-hidden="true">⌕</span><input type="search" aria-label="Найти сотрудника" placeholder="Имя, логин или должность" value={search} onChange={event => { closeMenu(); setSearch(event.target.value) }} /></label>
          {currentView === 'users' && <>
            <select aria-label="Уровень доступа" value={level} onChange={event => { closeMenu(); setLevel(event.target.value) }}><option value="all">Любой доступ</option><option value="owner">Собственник</option><option value="admin">Администратор</option><option value="member">Сотрудник</option></select>
            <select aria-label="Статус" value={status} onChange={event => { closeMenu(); setStatus(event.target.value) }}><option value="all">Все статусы</option><option value="active">Активные</option><option value="pending">Вход не настроен</option><option value="disabled">Отключённые</option></select>
          </>}
        </div>
        {(currentView === 'users' ? found.length : invites.length) === 0 && <p className="ua-empty">Ничего не найдено. Измените поиск или фильтры.</p>}
        {currentView === 'users' ? <>
          <table className="ua-table"><thead><tr><th>Сотрудник / должность</th><th>Уровень доступа</th><th>Статус</th><th>Последний вход</th><th><span className="sr-only">Действия</span></th></tr></thead><tbody>
            {found.map(row => <tr key={row.user.id} data-person={row.user.id}>
              <td><Person row={row} me={data.viewer.id} open={openEmployee} /></td>
              <td><Level row={row} /></td><td><Status row={row} /></td><td><LastLogin row={row} /></td>
              <td><MenuButton row={row} data={data} onOpen={event => showMenu(row.user.id, event)} /></td>
            </tr>)}
          </tbody></table>
          <div className="ua-mobile-users">{found.map(row => <article className="ua-mobile-person" key={row.user.id} data-person={row.user.id}>
            <div className="ua-mobile-head"><Person row={row} me={data.viewer.id} open={openEmployee} /><MenuButton row={row} data={data} onOpen={anchor => showMenu(row.user.id, anchor)} /></div>
            <div className="ua-mobile-facts"><Level row={row} /><Status row={row} /></div>
            <p className="ua-mobile-last">Последний вход: <span>{row.user.lastLoginAt ? formatMoment(row.user.lastLoginAt) : 'ещё не входил'}</span></p>
          </article>)}</div>
        </> : <>
          <table className="ua-table ua-invites-table"><thead><tr><th>Сотрудник / логин</th><th>Создано</th><th>Действует до</th><th>Кто пригласил</th><th><span className="sr-only">Действия</span></th></tr></thead><tbody>
            {invites.map(invite => { const row = data.rows.find(item => item.user.id === invite.userId)!; return <tr key={invite.id} data-invite={invite.id}>
              <td><Person row={row} me={data.viewer.id} open={openEmployee} /></td><td><time>{formatMoment(invite.createdAt)}</time></td>
              <td><time>{formatMoment(invite.expiresAt)}</time><p className="muted">Передать лично</p></td>
              <td>{inviter(data, invite)}</td><td><MenuButton row={row} data={data} invite={invite} onOpen={anchor => showMenu(row.user.id, anchor, invite.id)} /></td>
            </tr> })}
          </tbody></table>
          <div className="ua-mobile-users">{invites.map(invite => { const row = data.rows.find(item => item.user.id === invite.userId)!; return <article className="ua-mobile-person" key={invite.id} data-invite={invite.id}>
            <div className="ua-mobile-head"><Person row={row} me={data.viewer.id} open={openEmployee} /><MenuButton row={row} data={data} invite={invite} onOpen={anchor => showMenu(row.user.id, anchor, invite.id)} /></div>
            <div className="ua-invite-facts"><p>Создано: <strong>{formatMoment(invite.createdAt)}</strong></p><p>Действует до: <strong>{formatMoment(invite.expiresAt)}</strong></p><p>Пригласил: <strong>{inviter(data, invite)}</strong></p><p className="muted">Ссылку нужно передать лично</p></div>
          </article> })}</div>
        </>}
        <p className="ua-footnote">{currentView === 'users'
          ? 'Последний вход сохраняется и после сброса входа. Доступность каждого действия повторно проверяется при выполнении.'
          : 'Здесь только действующие приглашения, ожидающие регистрации. Ссылки передаются лично: создание ссылки не означает отправку письма. Существующую ссылку из реестра получить нельзя.'}</p>
      </>}
    </section>
    {menu && data && menuRow && <AccessMenu data={data} row={menuRow} invite={data.invites.find(invite => invite.id === menu.inviteId)} target={menu} close={closeMenu} choose={choose} />}
    <UsersAccessDialog state={state} flow={flow} workspace={workspace} viewer={viewer} />
  </>
}
function Person({ row, me, open }: { row: AccessRow; me: string; open: (id: string) => void }) {
  return <div className="ua-person"><Avatar user={row.user} /><div className="ua-person-copy">
    <div className="ua-person-name"><button className="link-button" onClick={() => open(row.user.id)}>{fullName(row.user)}</button>{row.user.id === me && <span>вы</span>}</div>
    <p className="ua-job">{row.user.jobTitle || 'Роль не указана'}</p><p className="ua-login">{row.user.login}</p>
  </div></div>
}
function Level({ row }: { row: AccessRow }) { return <span className={`ua-level ua-level-${accessLevel(row.user)}`}>{accessLevelLabel(row.user)}</span> }
function Status({ row }: { row: AccessRow }) { return <span className={`ua-status ua-status-${accessStatus(row)}`}>{accessStatusLabel(row)}</span> }
function LastLogin({ row }: { row: AccessRow }) { return row.user.lastLoginAt ? <time>{formatMoment(row.user.lastLoginAt)}</time> : <span className="muted">Ещё не входил</span> }
function inviter(data: AccessData, invite: PendingInviteDto) { const person = data.rows.find(row => row.user.id === invite.createdBy)?.user; return person ? fullName(person) : 'Не указан' }
function MenuButton({ row, data, invite, onOpen }: { row: AccessRow; data: AccessData; invite?: PendingInviteDto; onOpen: (anchor: HTMLButtonElement) => void }) {
  return <button className="ua-menu-button" aria-label={`Действия: ${fullName(row.user)}`} aria-haspopup="menu" disabled={accessOptions(data, row, invite).length === 0} data-menu={row.user.id} onClick={event => onOpen(event.currentTarget)}>···</button>
}
function AccessMenu({ data, row, invite, target, close, choose }: {
  data: AccessData; row: AccessRow; invite?: PendingInviteDto; target: MenuTarget; close: () => void; choose: (command: AccessCommand) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ top: 0, left: 0 })
  useLayer(true, close)
  useEffect(() => {
    const anchor = target.anchor.getBoundingClientRect(), menu = ref.current!
    setPosition({ left: Math.max(12, Math.min(innerWidth - menu.offsetWidth - 12, anchor.right - menu.offsetWidth)), top: Math.max(12, Math.min(innerHeight - menu.offsetHeight - 12, anchor.bottom + 7)) })
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const outside = (event: PointerEvent) => { if (!menu.contains(event.target as Node) && !target.anchor.contains(event.target as Node)) close() }
    document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('pointerdown', outside); if (target.anchor.isConnected) target.anchor.focus() }
  }, [target, close])
  return createPortal(<div className="ua-menu" role="menu" ref={ref} style={position} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close() } }}>
    <p className="ua-menu-heading">{fullName(row.user)}</p>
    {accessOptions(data, row, invite).map(option => <button
      key={option.action} role="menuitem" className={['reset', 'disable', 'revoke'].includes(option.action) ? 'ua-danger' : ''}
      data-action={option.action} disabled={Boolean(option.disabled)}
      onClick={() => choose({ action: option.action, userId: row.user.id, inviteId: invite?.id })}
    >{option.label}{option.disabled && <small>{option.disabled}</small>}</button>)}
  </div>, document.body)
}
