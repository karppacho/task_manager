import { Fragment, useEffect, type ReactNode } from 'react'
import type { DirectoryItem, UserDto } from '@task-manager/shared/model'
import { LOGO_URL, PRODUCT_NAME } from '../brand'
import { yearIfOther } from '../dates'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { promptInstall, useInstallMode } from '../pwa'
import { fullName } from '../workspace'
import { MENU_SECTIONS, SECTION_TITLES, menuSection, type MenuSection, type Section } from './sections'
import './navigation.css'
import { watchMobileClose } from '../nav/mobileClose'
import { useSidebarScrollbar } from './scroll/useSidebarScrollbar'

export type { Section } from './sections'

interface Props {
  section: Section
  employee?: 'self' | 'other'
  adminHelpRef: (element: HTMLSpanElement | null) => void
  onSection: (section: Section) => void
  units: { unit: DirectoryItem; count: number }[]
  activeUnitId: string | null
  onSelectUnit: (id: string | null) => void
  taskCount: number
  myTaskCount?: number
  /** Personal review queue, including authored subtasks; separate from active tasks. */
  reviewCount?: number
  /** Unread messages in the general chat. */
  chatUnread: number
  /** Unread messages in group and direct chats (all of them). */
  chatsUnread: number
  /** Signed-in user; null in the demo. */
  me: UserDto | null
  /** The notification bell, shown in the phone bar and in the sidebar head. */
  bell?: ReactNode
  onLogout: () => void
  onLogoutAll: () => void
  /** The phone menu drawer; owned by MainScreen so that Back and the edge swipe can open and close it (and the tour, later). */
  menuOpen: boolean
  onMenuOpen: (open: boolean) => void
  /** «Пульс» in the menu: people with reports, holders of right 7 and the owner; the others' table would hold only themselves. */
  showPulse: boolean
  /** «Администрирование» in the menu: anyone holding a right it serves (canSeeAdminSection). */
  showAdmin: boolean
}

/** Sections on the left; on a phone a slim top bar whose menu button slides the same panel in. */
export function Sidebar(props: Props) {
  const { section } = props
  const chatUnread = props.chatUnread + props.chatsUnread
  const { menuOpen: open, onMenuOpen: setOpen } = props
  const scroll = useSidebarScrollbar(open)

  // A menu opened by history Back has no fresh user activation; Chrome may skip its new history mark.
  // A native close request still closes this menu on the next Android Back, without leaving the app.
  useEffect(() => open ? watchMobileClose(() => setOpen(false)) : undefined, [open, setOpen])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('keydown', onKey)
    // The page under the drawer stays put while it is open.
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [open])

  return (
    <>
      <header className="mobile-bar">
        <button
          type="button"
          className="mobile-bar-menu"
          data-help="nav.menu"
          aria-label={chatUnread > 0 ? `Меню, непрочитанных сообщений: ${chatUnread}` : 'Меню'}
          aria-expanded={open}
          aria-controls="app-sidebar"
          onClick={() => setOpen(true)}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
          {chatUnread > 0 && <span className="mobile-bar-dot" aria-hidden="true" />}
        </button>
        <img src={LOGO_URL} alt="" width="32" height="32" />
        <span className="mobile-bar-title" data-section={props.employee ?? menuSection(section)}>
          {props.employee === 'self' ? 'Моя карточка' : props.employee ? 'Сотрудник' : SECTION_TITLES[menuSection(section)]}
        </span>
        {/* «Помощь» on the questions of the section on screen. */}
        {!props.employee && section === 'admin' ? <span className="admin-mobile-help-slot" ref={props.adminHelpRef} /> :
        <button type="button" className="mobile-bar-help" aria-label="Помощь" data-help="nav.help-button" onClick={() => props.onSection('help')}>
          ?
        </button>}
        {props.bell}
      </header>
      {open && <div className="sidebar-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />}
      <nav
        id="app-sidebar"
        className={`sidebar${open ? ' is-open' : ''}`}
        aria-label="Разделы"
        // On a phone any choice in the drawer also closes it; folding «Отделы» is not a choice.
        onClick={(e) => (e.target as HTMLElement).closest('button:not(.sidebar-section-toggle)') && setOpen(false)}
      >
        <div className="sidebar-scroll" ref={scroll.ref} tabIndex={0} role="group" aria-label="Пункты меню">
          <div className="sidebar-content"><SidebarContent {...props} /></div>
        </div>
        <span className="sidebar-scrollbar" ref={scroll.trackRef} aria-hidden="true" hidden>
          <span className="sidebar-scrollbar-thumb" ref={scroll.thumbRef} />
        </span>
      </nav>
    </>
  )
}

function SidebarContent(props: Props) {
  const { section, onSection, taskCount, chatUnread, chatsUnread, me } = props
  const openEmployee = useOpenEmployee()
  const active = props.employee ? null : menuSection(section)
  const anchors: Record<MenuSection, { anchor: string }> = {
    overview: { anchor: 'nav.people' }, my: { anchor: 'nav.my' }, tasks: { anchor: 'nav.tasks' },
    review: { anchor: 'nav.review' }, roadmap: { anchor: 'nav.roadmap' }, chat: { anchor: 'nav.chat' },
    chats: { anchor: 'nav.chats' }, pulse: { anchor: 'nav.pulse' }, admin: { anchor: 'nav.admin' },
    help: { anchor: 'nav.help' }, settings: { anchor: 'nav.settings' },
  }
  const paths: Record<MenuSection, string> = {
    overview: 'M4 4h16v5H4zM12 9v5M5 14h14M5 14v6M19 14v6M12 14v6',
    my: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
    tasks: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    review: 'M7 4h10a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 3h6v3H9zM8 13l3 3 5-6',
    roadmap: 'M4 5h16M4 12h11M4 19h8M7 3v4M12 10v4M9 17v4',
    chat: 'M21 11a8 8 0 0 1-8 8H6l-4 3V11a9 9 0 0 1 19 0M7 10h10M7 14h7',
    chats: 'M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
    pulse: 'M2 12h5l3-8 4 16 3-8h5',
    admin: 'M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3zM9 12l2 2 4-4',
    help: 'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01M22 12A10 10 0 1 1 2 12a10 10 0 0 1 20 0',
    settings: 'M4 7h16M4 17h16M8 4v6M16 14v6',
  }
  return <>
    <div className="sidebar-brand">
      <img src={LOGO_URL} alt="" width="40" height="40" />
      <div><span className="sidebar-brand-name">{PRODUCT_NAME}</span></div>
      {props.bell}
      <button type="button" className="sidebar-close" aria-label="Закрыть меню" onClick={() => props.onMenuOpen(false)}>×</button>
    </div>
    <div className="sidebar-main navigation-v2-menu" data-help="menu.main">
      {MENU_SECTIONS.filter(id => id !== 'admin' || props.showAdmin).map(id => {
        const count = id === 'review' ? props.reviewCount ?? 0 : id === 'my' ? props.myTaskCount : id === 'tasks' ? taskCount : id === 'chat' ? chatUnread : id === 'chats' ? chatsUnread : undefined
        return <Fragment key={id}>
          {(id === 'admin' || id === 'help') && <div className="sidebar-divider navigation-group-divider" />}
          <button type="button"
            className={`sidebar-link${active === id ? ' is-active' : ''}`}
            aria-current={active === id ? 'page' : undefined}
            data-help={anchors[id].anchor}
            data-testid={`nav-${id}`}
            title={id === 'tasks' || id === 'my' ? 'Активные задачи без проверки и завершённых' : undefined}
            onClick={() => onSection(id)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[id]} /></svg>
            {id === 'pulse' ? <span data-help="nav.rating">{SECTION_TITLES[id]}</span> : SECTION_TITLES[id]}
            {count !== undefined && (id === 'review' || id === 'tasks' || id === 'my' || count > 0) && <span
              className={`sidebar-count${id === 'review' ? ` review-count${count === 0 ? ' is-zero' : ''}` : ''}`}
              data-testid={id === 'review' ? 'review-count' : undefined}
              aria-label={id === 'review' ? `На проверке: ${count}` : id === 'chat' || id === 'chats' ? `Непрочитанных: ${count}` : undefined}>{count}</span>}
          </button>
        </Fragment>
      })}
    </div>
    <InstallLink onSection={onSection} />
    {me && <div className="sidebar-user">
      <div className="sidebar-divider" />
      <button type="button" className="sidebar-user-name" aria-current={props.employee === 'self' ? 'page' : undefined} title="Моя карточка" data-help="nav.me" onClick={() => openEmployee(me.id)}>
        {fullName(me)}<span className="sidebar-brand-sub">{me.login}</span>
      </button>
      <div className="sidebar-logout" data-help="menu.logout">
        <button type="button" className="sidebar-sublink" onClick={props.onLogout}>Выйти</button>
        <button type="button" className="sidebar-sublink" onClick={props.onLogoutAll}>Выйти на всех устройствах</button>
      </div>
    </div>}
    <span className="sidebar-version">Версия от {BUILD_LABEL}</span>
  </>
}

// Moscow time, like every date in the app: «27.10, 14:05»; a build of another year than the current one has its year.
const BUILD_AT = new Date(__BUILD_TIME__)
const BUILD_LABEL = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  ...yearIfOther(BUILD_AT),
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Moscow',
}).format(BUILD_AT)

/** «Установить приложение»: the browser's own dialog when it offered one, otherwise the steps in «Настройки». */
function InstallLink({ onSection }: { onSection: (section: Section) => void }) {
  const mode = useInstallMode()
  if (mode === 'none') return null
  return (
    <div className="sidebar-user">
      <div className="sidebar-divider" />
      <button
        type="button"
        className="sidebar-sublink"
        data-help="menu.install"
        onClick={() => (mode === 'prompt' ? void promptInstall() : onSection('settings'))}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
        </svg>
        Установить приложение
      </button>
    </div>
  )
}
