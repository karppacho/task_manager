import { useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { Sheet } from '../components/ui'
import { onTourActivityChange, tourRunning } from '../help/engine/activity'
import { HelpButton } from '../help/HelpButton'
import type { Lookup } from '../workspace'
import { seedAdminDemo } from './api'
import { DisabledTab } from './DisabledTab'
import { DirectionsTab } from './DirectionsTab'
import { GroupsTab } from './GroupsTab'
import { JournalTab } from './JournalTab'
import { PlacesAdminTab } from './PlacesAdminTab'
import { adminTabsFor, currentTab, type AdminTab, type TabInfo } from './tabs'
import { UnitRightsTab } from './UnitRightsTab'
import { UsersAccessTab } from './UsersAccessTab'
import './admin.css'

// The tab buttons only switch the tab on the page (it is not written anywhere): a «Помощь» tour of the admin questions taps them
// for the person, or «Далее» does (help/tours/other.ts).
const TAB_ANCHORS: Record<AdminTab, { anchor: string }> = {
  users: { anchor: 'nav.admin-users' },
  directions: { anchor: 'nav.admin-directions' },
  rights: { anchor: 'nav.admin-rights' },
  places: { anchor: 'nav.admin-places' },
  disabled: { anchor: 'nav.admin-disabled' },
  groups: { anchor: 'nav.admin-groups' },
  journal: { anchor: 'nav.admin-journal' },
}

export interface AdminPageProps {
  workspace: WorkspaceDto
  lookup: Lookup
  /** Who is looking: the signed-in user, in the demo the person chosen in «Смотреть как». */
  viewer: UserDto
  /** Loads the workspace again after a change (the directory, the rights of the viewer). */
  onChanged: () => Promise<void>
  mobileHelpTarget?: HTMLElement | null
}

/**
 * «Администрирование»: rights of departments, departments and offices, disabled accounts, others’ groups, the journal.
 * Each tab is for the holders of the right it serves and is hidden from everyone else; the first of the viewer’s tabs opens.
 * The tab lives in the state, not in the address: MainScreen keeps only the parameters it knows when «Back» rewrites the address.
 */
export function AdminPage({ workspace, lookup, viewer, onChanged, mobileHelpTarget }: AdminPageProps) {
  // The demo build keeps its own copy of the company here; it starts before any tab asks for it.
  useState(() => seedAdminDemo(lookup, viewer))
  const [asked, setAsked] = useState<AdminTab | null>(null)
  const tabs = adminTabsFor(viewer)
  const tab = currentTab(tabs, asked)
  const openTab = tabs.find((item) => item.id === tab)
  const props = { lookup, viewer, onChanged }
  const inTour = useSyncExternalStore(onTourActivityChange, tourRunning, () => false)
  const contextHelp = <AdminHelp tab={openTab} viewer={viewer} lookup={lookup} />

  return (
    <>
      <header className="page-head admin-page-head">
        <div className="page-head-title">
          <span className="mono-label with-checker">Права и структура</span>
          <h1>
            <span className="marker">Администрирование</span>
          </h1>
        </div>
        {contextHelp}
      </header>
      {mobileHelpTarget && createPortal(<AdminHelp tab={openTab} viewer={viewer} lookup={lookup} mobile />, mobileHelpTarget)}

      <div className={inTour ? 'admin is-help-tour' : 'admin'} data-tab-count={tabs.length}>
        {tabs.length > 1 && (
          <div className="toolbar admin-bar" data-help="admin.tabs">
            <div className="segmented admin-tabs" role="group" aria-label="Разделы администрирования">
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={item.id === tab ? 'is-active' : undefined}
                  aria-pressed={item.id === tab}
                  data-help={TAB_ANCHORS[item.id].anchor}
                  onClick={() => setAsked(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <label className="admin-tab-select">
              <select value={tab ?? ''} aria-label="Раздел администрирования" onChange={(event) => {
                const next = tabs.find((item) => item.id === event.target.value)
                if (next) setAsked(next.id)
              }}>
                {tabs.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </label>
          </div>
        )}

        {tab === 'users' && <UsersAccessTab workspace={workspace} {...props} />}
        {tab === 'directions' && <DirectionsTab key={viewer.id} {...props} />}
        {tab === 'rights' && <UnitRightsTab key="rights" {...props} />}
        {tab === 'places' && <PlacesAdminTab key="places" {...props} />}
        {tab === 'disabled' && <DisabledTab key="disabled" {...props} />}
        {tab === 'groups' && <GroupsTab key="groups" {...props} />}
        {tab === 'journal' && <JournalTab key="journal" {...props} />}
        {tab === null && <p className="card list-empty">В этом разделе для вас пока ничего нет: нужны права на отключение учёток, отделы и офисы, группы или раздачу прав.</p>}
      </div>
    </>
  )
}

function AdminHelp({ tab, viewer, lookup, mobile = false }: { tab?: TabInfo; viewer: UserDto; lookup: Lookup; mobile?: boolean }) {
  const [directionsOpen, setDirectionsOpen] = useState(false)
  const label = tab ? 'Помощь: «' + tab.label + '»' : 'Помощь: администрирование'
  const className = mobile ? 'mobile-bar-help admin-help-mobile' : 'admin-help'
  if (tab?.id === 'directions') {
    return <>
      <button type="button" className={'help-button ' + className} aria-label={label} title={label} onClick={() => setDirectionsOpen(true)}>?</button>
      {directionsOpen && <Sheet title="Настройки направлений" onClose={() => setDirectionsOpen(false)}>
        <p>Отдельное направление определяет, кого подчинённые видят в дереве, опросе и недельных итогах. Выберите сотрудника, чтобы проверить, что увидит его команда.</p>
      </Sheet>}
    </>
  }

  return <HelpButton className={className} topic="admin"
    questionId={tab?.id === 'users' ? 'people-admin-actions' : tab ? 'admin-' + tab.id : 'admin-what'}
    me={viewer} lookup={lookup} aria-label={label} />
}
