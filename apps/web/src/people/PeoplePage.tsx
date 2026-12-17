import { useState } from 'react'
import { belongsToDivision, countPeople, searchPeople, type EmployeeTasksReadResponse, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { DivisionFilters } from '../structure/DivisionFields'
import { useDivisionFilters } from '../structure/useDivisionFilters'
import { membershipLabel } from '../structure/model'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { formatPoints } from '../components/ratingFormat'
import { formatMoment } from '../components/ui'
import { fullName, treePeople, type Lookup } from '../workspace'
import { useOpenEmployee } from './EmployeeCardHost'
import { InviteForm } from './InviteForm'
import { StructurePage } from './StructurePage'
import { DEMO } from '../api'
import { EfficiencyRing } from '../pulse/EfficiencyRing'
import { useEmployeeEfficiency, type EfficiencyDetails } from '../pulse/employeeEfficiency'
import { WriteButton } from './WriteButton'
import { InviteLinkCard, type IssuedInvite } from './InviteLinkCard'
import { useEmployeeTasks } from './useEmployeeTasks'
import './people.css'

/** The views of «Сотрудники» (the structure moved here from its own menu item; «Отделы и офисы» is a view of «Задачи» since 30.10). */
export type PeopleTab = 'list' | 'structure'

// `anchor`: what a «Помощь» tour points at; a tab opens without writing anything, so a tour may tap it for the person.
const TABS: { id: PeopleTab; label: string; anchor: string }[] = [
  { id: 'list', label: 'Список', anchor: 'nav.people-list' },
  { id: 'structure', label: 'Структура', anchor: 'nav.people-structure' },
]

/** What a tour points at in the list: its first row stands for all of them (a long list leaves no room beside it for a hint). */
const FIRST_ROW = { anchor: 'people.person' }

interface Props {
  workspace: WorkspaceDto
  lookup: Lookup
  /** Holders of right 1 and people with active reports invite. */
  canInvite: boolean
  onChanged: () => Promise<void>
  /** «Список» or «Структура»; kept in the address by MainScreen. */
  tab: PeopleTab
  onTab: (tab: PeopleTab) => void
  /** Overview already provides the list/tree switcher in its navigation. */
  showViewTabs?: boolean
}

/** «Сотрудники»: everyone in the company with a search; a click opens the card; invites for those who may. */
export function PeoplePage({ workspace, lookup, canInvite, onChanged, tab, onTab, showViewTabs = true }: Props) {
  // One query for both tabs: switching keeps the text (decision 30.10, evening).
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [invite, setInvite] = useState<IssuedInvite | null>(null)
  const openEmployee = useOpenEmployee()
  const everyone = tab === 'structure' ? treePeople(lookup) : [...lookup.users.values()]
  const divisions = useDivisionFilters(lookup)
  const matching = everyone.filter(person => belongsToDivision(person, divisions.employeeDivisionId))
  const found = searchPeople(matching, query)
  const counts = countPeople(matching)
  const metrics = useEmployeeTasks(workspace, { lookup, viewer: workspace.me }, {}, tab === 'list')
  const efficiency = useEmployeeEfficiency(workspace, lookup, workspace.me, tab === 'list')
  const employeeMetrics = new Map(metrics.data?.employees.map(employee => [employee.employeeId, employee]))

  const divisionFilter = <DivisionFilters divisions={[...lookup.divisions.values()]} employee={divisions.employeeDivisionId}
    task={null} company={false} onEmployee={divisions.setEmployee} />

  return (
    <div className={`people-page${showViewTabs ? '' : ' people-page-overview'}`}>
      <div className="people-tools">
        <header className={`page-head people-head${showViewTabs ? '' : ' people-head-overview'}`}>
          {showViewTabs && <div className="page-head-title">
            <span className="mono-label with-checker">
              {counts.active} {tab === 'structure' && lookup.directionRootId ? 'в направлении' : 'в компании'}{counts.disabled > 0 && `, отключено: ${counts.disabled}`}
            </span>
            <h1>
              <span className="marker">Сотрудники</span>
            </h1>
          </div>}
          <div className="page-head-actions">
            <label className="search" data-help="people.search">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-4-4" />
              </svg>
              <input type="search" placeholder="Имя, роль" aria-label="Поиск по имени и роли" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            {canInvite &&
              (creating ? (
                <button type="button" className="btn btn-primary people-invite" onClick={() => setCreating(false)}>
                  Скрыть форму
                </button>
              ) : (
                // A tour taps it for the person: it only opens the form (nothing is written), and never closes it — so it is lit only here.
                <button type="button" className="btn btn-primary people-invite" data-help="nav.people-invite" onClick={() => setCreating(true)}>
                  Пригласить
                </button>
              ))}
          </div>
        </header>
        {divisionFilter}
      </div>

      {invite && <InviteLinkCard invite={invite} onClose={() => setInvite(null)} />}

      {canInvite && creating && (
        <InviteForm
          workspace={workspace}
          users={everyone}
          onCreated={async (created) => {
            setInvite({ user: created.user, link: created })
            setCreating(false)
            await onChanged()
          }}
        />
      )}

      {divisions.notice && <p className="muted" role="status">{divisions.notice}</p>}
      {showViewTabs && <div className="toolbar people-tabs">
        <div className="segmented" role="group" aria-label="Вид">
          {TABS.map((t) => (
            <button key={t.id} type="button" className={t.id === tab ? 'is-active' : undefined} aria-pressed={t.id === tab} data-help={t.anchor} onClick={() => onTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>}

      {tab === 'structure' ? (
        <StructurePage lookup={lookup} query={query} employeeDivisionId={divisions.employeeDivisionId} />
      ) : (
        <>
          {metrics.error != null && found.length > 0 && (
            <div className="people-metrics-notice" role="status">
              Не удалось загрузить показатели сотрудников.
              <button type="button" onClick={metrics.retry}>Повторить</button>
            </div>
          )}
          {!showViewTabs && found.length > 0 && <p className="people-result-count muted" role="status">Найдено: {found.length}</p>}
          <section className="card users people-list" aria-label="Сотрудники" aria-busy={metrics.loading}>
            {found.length === 0 && <p className="people-empty muted">Никого не нашли.</p>}
            {found.map((user, index) => <div className="people-contact-row" key={user.id}>
              <PersonRow
                user={user}
                lookup={lookup}
                isMe={user.id === workspace.me.id}
                anchor={index === 0 ? FIRST_ROW.anchor : undefined}
                onOpen={() => openEmployee(user.id)}
                metrics={employeeMetrics.get(user.id)}
                metricsLoading={metrics.loading}
                efficiency={efficiency.get(user.id)}
              />
              {!DEMO && !user.disabled && user.id !== workspace.me.id && <WriteButton userId={user.id} label={`Написать: ${fullName(user)}`} />}
            </div>)}
          </section>
          {found.length > 0 && <p className="people-metrics-note">{metrics.unavailable ? 'Показатели задач и рейтинг доступны в рабочей версии с сервером.' : 'Просроченные входят в активные. Баллы и место — за текущую неделю.'}</p>}
        </>
      )}
    </div>
  )
}

type EmployeeMetrics = EmployeeTasksReadResponse['employees'][number]

function PersonRow({ user, lookup, isMe, anchor, onOpen, metrics, metricsLoading, efficiency }: {
  user: UserDto; lookup: Lookup; isMe: boolean; anchor?: string; onOpen: () => void
  metrics?: EmployeeMetrics; metricsLoading: boolean; efficiency?: EfficiencyDetails
}) {
  const manager = user.managerId ? lookup.users.get(user.managerId) : undefined
  const unit = user.unitId ? lookup.units.get(user.unitId)?.name : null
  return (
    <PersonActionRow className={`user-row people-row${user.disabled ? ' is-disabled' : ''}`} anchor={anchor} label={`Открыть сотрудника: ${fullName(user)}`} onSelect={onOpen}>
      <Avatar user={user} />
      <span className="user-row-main">
        <span className={efficiency ? 'efficiency-name' : undefined}>
          <span className="user-row-name">
            {fullName(user)}
            {isMe && <span className="muted"> · это вы</span>}
            {user.disabled && <span className="tag tag-cancelled people-tag">Отключён</span>}
            {user.isAdmin && !user.disabled && <span className="tag people-tag">Администратор</span>}
          </span>
          <EfficiencyRing details={efficiency} name={fullName(user)} size="tree" />
        </span>
        <span className="muted">{user.jobTitle || 'Роль не указана'}</span>
        <span className="people-facts muted">
          {manager && <span>Руководитель: {fullName(manager)}</span>}
          {unit && <span>{unit}</span>}
          <span>{membershipLabel(user, lookup.divisions)}</span>
          {user.headedUnitIds.length > 0 && <span>Руководит: {user.headedUnitIds.map(id => lookup.units.get(id)?.name).filter(Boolean).join(', ')}</span>}
          <span>{user.lastLoginAt ? `Последний вход: ${formatMoment(user.lastLoginAt)}` : 'Входов ещё не было'}</span>
        </span>
      </span>
      <EmployeeFigures metrics={metrics} loading={metricsLoading} />
    </PersonActionRow>
  )
}

function EmployeeFigures({ metrics, loading }: { metrics?: EmployeeMetrics; loading: boolean }) {
  const rating = metrics?.weeklyRating
  const missing = loading ? '…' : '—'
  return (
    <span className="people-metrics" aria-label="Показатели сотрудника">
      <EmployeeFigure value={metrics ? String(metrics.summary.active) : missing} label="Активные" unavailable={!metrics} />
      <EmployeeFigure value={metrics ? String(metrics.summary.overdue) : missing} label="Просрочено" unavailable={!metrics} danger={(metrics?.summary.overdue ?? 0) > 0} title="Просроченные задачи входят в число активных" />
      <EmployeeFigure value={metrics ? String(metrics.summary.review) : missing} label="На проверке" unavailable={!metrics} title="Переданы автору для проверки результата; считаются отдельно от активных" />
      <EmployeeFigure
        value={rating ? formatPoints(rating.score) : missing}
        label="Рейтинг недели"
        unavailable={!rating}
        danger={(rating?.score ?? 0) < 0}
        note={rating ? `${rating.place}-е место` : metrics ? 'Нет места' : undefined}
        title={rating ? 'Баллы и место за текущую неделю' : metrics ? 'За текущую неделю места в рейтинге пока нет. Это не ноль баллов.' : 'Показатели пока недоступны'}
      />
    </span>
  )
}

function EmployeeFigure({ value, label, unavailable, danger, title, note }: { value: string; label: string; unavailable: boolean; danger?: boolean; title?: string; note?: string }) {
  return (
    <span className={`people-metric${danger ? ' is-danger' : ''}`} title={title}>
      <span className={`people-metric-value${unavailable ? ' is-unavailable' : ''}`}>{value}</span>
      <span className="people-metric-label">{label}</span>
      {note && <span className="people-metric-detail">{note}</span>}
    </span>
  )
}
