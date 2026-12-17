import { useId, useMemo, useState, type ReactNode } from 'react'
import { canAssign, type EmployeeTaskCategory, type Task, type UserDto } from '@task-manager/shared/model'
import { useAppActions } from '../appActions'
import { DEMO } from '../api'
import { DailyReportsEmployeeHistory } from '../chat/DailyReportsEmployeeHistory'
import { ErrorNote } from '../components/ui'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { EmployeeProfile, EmployeeProfileIdentity } from '../people/EmployeeCard'
import { employeeTarget, EMPLOYEE_CATEGORIES, EMPLOYEE_STATES, type EmployeeTarget } from '../people/employeeNavigation'
import { employeeRowsLookup, searchEmployeeTaskRows } from '../people/employeeTaskRows'
import { useEmployeeTasks } from '../people/useEmployeeTasks'
import { useEmployeeTaskRows } from '../people/useEmployeeTaskRows'
import { EfficiencyRing } from '../pulse/EfficiencyRing'
import { useEmployeeEfficiency } from '../pulse/employeeEfficiency'
import { fullName, type Lookup } from '../workspace'
import { membershipLabel } from '../structure/model'
import { TaskTable } from './TaskTable'
import './offices.css'
import './employeePage.css'

export type { EmployeeTarget } from '../people/employeeNavigation'

const PROFILE_ANCHOR = { anchor: 'nav.employee-profile' }

export interface EmployeePageProps {
  user: UserDto
  /** Existing visible workspace tasks; missing model IDs are hydrated rather than filtered away. */
  tasks: Task[]
  lookup: Lookup
  viewer: UserDto
  /** A passes workspace identity; legacy PlacesTab uses the tasks/viewer/user snapshot. */
  dataSource?: object
  /** Controlled by A when provided. Defaults: tasks/active/all categories. */
  target?: EmployeeTarget
  /** Filter/tab changes replace selection without adding a navigation layer. */
  onSelectionChange?: (target: EmployeeTarget) => void
  /** Controlled with onQueryChange; otherwise local edits last until this external query changes. */
  query?: string
  onQueryChange?: (query: string) => void
  onOpenEmployee?: (target: EmployeeTarget) => void
  onOpenTask?: (taskId: string) => void
  onCreateTask?: (input: { responsibleId: string }) => void
  /** A owns the return context and closes exactly one existing layer. */
  onBack?: () => void
  backLabel?: string
  onChanged?: () => Promise<void>
  keepTasks?: (tasks: readonly Task[]) => void
  /** C's ready component, only mounted for the active viewer's own profile. */
  selfEmailSlot?: ReactNode
}

/** Compatible with the existing PlacesTab call; A may supply the agreed navigation callbacks. */
export function EmployeePage(props: EmployeePageProps) {
  const actions = useAppActions()
  const openEmployee = useOpenEmployee()
  return <EmployeePageView {...props}
    onOpenEmployee={props.onOpenEmployee ?? (target => openEmployee(target.employeeId))}
    onOpenTask={props.onOpenTask ?? actions.openTask}
    onCreateTask={props.onCreateTask ?? actions.newTask}
    onChanged={props.onChanged ?? actions.reload}
    keepTasks={props.keepTasks ?? actions.keepTasks}
  />
}

export interface EmployeePageViewProps extends EmployeePageProps {
  onOpenEmployee: (target: EmployeeTarget) => void
  onOpenTask: (taskId: string) => void
  onCreateTask: (input: { responsibleId: string }) => void
  onChanged: () => Promise<void>
  /** Stable callback to the app's existing extraTasks owner, never another task cache. */
  keepTasks: (tasks: readonly Task[]) => void
}

/** Standalone component for A: no router or app-actions provider is required here. */
export function EmployeePageView({ user, tasks, lookup, viewer, dataSource, target, onSelectionChange, query, onQueryChange, onOpenEmployee, onOpenTask, onCreateTask, onBack, backLabel, onChanged, keepTasks, selfEmailSlot }: EmployeePageViewProps) {
  const tabsId = useId()
  const [local, setLocal] = useState(() => employeeTarget(user.id))
  const selection = target ?? (local.employeeId === user.id ? local : employeeTarget(user.id))
  const matched = selection.employeeId === user.id
  const [search, setSearch] = useState<{ employeeId: string; external: string | undefined; value: string } | null>(null)
  const currentQuery = onQueryChange ? query ?? '' : search?.employeeId === user.id && search.external === query ? search.value : query ?? ''
  // Legacy PlacesTab filters tasks again for every clock-driven lookup. Equal DTOs are the same source.
  // A supplies dataSource=workspace instead, retaining explicit workspace/access invalidation.
  const legacySignature = useMemo(() => JSON.stringify({ tasks: [...tasks].sort((left, right) => left.id.localeCompare(right.id)), viewer, user }), [tasks, viewer, user])
  const legacySource = useMemo(() => ({ signature: legacySignature }), [legacySignature])
  const efficiency = useEmployeeEfficiency(dataSource ?? legacySource, lookup, viewer, matched).get(user.id)
  const model = useEmployeeTasks(dataSource ?? legacySource, { lookup, viewer }, { employeeIds: [user.id], state: selection.state }, matched && selection.tab === 'tasks')
  const rows = useEmployeeTaskRows(selection.tab === 'tasks' && matched ? model.data : null, user.id, lookup, keepTasks)
  const rowLookup = useMemo(() => rows.data ? employeeRowsLookup(lookup, rows.data.context) : lookup, [lookup, rows.data])
  const employee = model.data?.employees.find(row => row.employeeId === user.id)
  const loading = model.loading || rows.loading
  const error = model.error ?? rows.error
  const change = (patch: Partial<Omit<EmployeeTarget, 'employeeId'>>) => {
    const next = employeeTarget(user.id, { ...selection, ...patch })
    if (!target) setLocal(next)
    onSelectionChange?.(next)
  }
  const categoryLabel = (id: EmployeeTaskCategory, label: string) => id === 'assigned' && user.id === viewer.id ? 'Поставлены мне' : label
  const groups = EMPLOYEE_CATEGORIES.flatMap(category => {
    if (!rows.data || (selection.category && category.id !== selection.category)) return []
    const shown = searchEmployeeTaskRows(rows.data.groups[category.id], currentQuery)
    return shown.length ? [{ category, shown }] : []
  })
  if (!matched) return <p className="card list-empty" role="status">Загружаем сотрудника…</p>
  const badge = <EfficiencyRing details={efficiency} name={fullName(user)} size="profile" />
  const createTask = canAssign(viewer, user.id, lookup.org) && (
    <button type="button" className="btn btn-primary" onClick={() => onCreateTask({ responsibleId: user.id })}>+ Поставить задачу</button>
  )
  const history = !DEMO && lookup.org.isBelow(user.id, viewer.id) && <DailyReportsEmployeeHistory key={user.id} userId={user.id} name={fullName(user)} />
  const identityActions = createTask || history ? <>{createTask}{history}</> : undefined
  return (
    <div className="offices employee-page">
      {onBack && <div className="employee-route">
        <button type="button" className="employee-back" onClick={onBack}>← Назад{backLabel && ' · ' + backLabel}</button>
        <span className="marker">{user.id === viewer.id ? 'Моя карточка' : 'Сотрудник'}</span>
      </div>}
      <div className="toolbar employee-tabs">
        <div className="segmented" role="tablist" aria-label="Страница сотрудника" onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const tab = event.key === 'Home' ? 'tasks' : event.key === 'End' ? 'profile' : selection.tab === 'tasks' ? 'profile' : 'tasks'
          change({ tab })
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-employee-tab="${tab}"]`)?.focus()
        }}>
          {(['tasks', 'profile'] as const).map(tab => <button key={tab} type="button" role="tab" id={`${tabsId}-${tab}-tab`} aria-controls={`${tabsId}-${tab}`} data-employee-tab={tab} data-help={tab === 'profile' ? PROFILE_ANCHOR.anchor : undefined} aria-selected={selection.tab === tab} tabIndex={selection.tab === tab ? 0 : -1} className={selection.tab === tab ? 'is-active' : undefined} onClick={() => change({ tab })}>{tab === 'tasks' ? 'Задачи' : 'Профиль'}</button>)}
        </div>
      </div>
      {selection.tab === 'profile' ? (
        <section className="employee-profile-card" role="tabpanel" id={`${tabsId}-profile`} aria-labelledby={`${tabsId}-profile-tab`}>
          <EmployeeProfile userId={user.id} viewerId={viewer.id} accessSource={dataSource ?? legacySource} lookup={lookup} onOpen={id => onOpenEmployee(employeeTarget(id))} onChanged={onChanged} onClose={onBack ?? (() => change({ tab: 'tasks' }))} selfEmailSlot={selfEmailSlot} layout="page" identityBadge={badge} identityActions={identityActions} />
        </section>
      ) : (
        <section role="tabpanel" id={`${tabsId}-tasks`} aria-labelledby={`${tabsId}-tasks-tab`} aria-busy={loading}>
          <EmployeeProfileIdentity user={user} lookup={lookup} badge={badge} actions={identityActions}
            location={`${user.officeId ? lookup.offices.get(user.officeId)?.name ?? 'Офис не найден' : 'Офис не указан'} · ${membershipLabel(user, lookup.divisions)}`} />
          <div className="toolbar office-filters employee-states" role="group" aria-label="Статус задач">
            {EMPLOYEE_STATES.map(state => <button key={state.id} type="button" className={`chip${selection.state === state.id ? ' is-active' : ''}`} aria-pressed={selection.state === state.id} onClick={() => change({ state: state.id })}>{state.label}<span className="office-chip-count">{employee ? employee.summary[state.id] : model.loading ? '…' : '—'}</span></button>)}
          </div>
          <div className="employee-task-filters">
            <label className="search">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
              <input type="search" placeholder="Найти задачу" aria-label="Поиск по задачам сотрудника" value={currentQuery} onChange={event => {
              if (onQueryChange) onQueryChange(event.target.value)
              else setSearch({ employeeId: user.id, external: query, value: event.target.value })
            }} /></label>
            <select className="filter-choice" aria-label="Категория задач" value={selection.category ?? ''} onChange={event => change({ category: event.target.value ? event.target.value as EmployeeTaskCategory : null })}><option value="">Все категории</option>{EMPLOYEE_CATEGORIES.map(category => <option key={category.id} value={category.id}>{categoryLabel(category.id, category.label)}</option>)}</select>
          </div>
          {model.unavailable ? <p className="card list-empty">Задачи сотрудника по категориям доступны в рабочей версии с сервером.</p> : error != null ? (
            <div className="card employee-load-note"><ErrorNote error={error} /><button type="button" className="chip chip-sm" onClick={model.retry}>Повторить</button></div>
          ) : loading ? <p className="card list-empty" role="status">Загружаем задачи…</p> : rows.data && (
            <>
              {rows.data.unavailable.length > 0 && <div className="employee-unavailable" role="status">Некоторые задачи изменились или стали недоступны. <button type="button" className="person-link" onClick={model.retry}>Обновить</button></div>}
              {!groups.length && !rows.data.unavailable.length && <div className="card list-empty" role="status">
                {currentQuery.trim() ? 'По этому запросу задач нет.' : 'В этом разделе пока нет задач.'}
                {(selection.category || currentQuery) && <button className="link-button" type="button" onClick={() => {
                  change({ category: null })
                  if (onQueryChange) onQueryChange('')
                  else setSearch(null)
                }}>Сбросить фильтры</button>}
              </div>}
              {groups.map(({ category, shown }) => {
                return <section key={category.id} className="employee-group" aria-label={categoryLabel(category.id, category.label)}>
                  <h2 className="employee-group-title">{categoryLabel(category.id, category.label)}<span className="employee-group-count">{shown.length}</span></h2>
                  <TaskTable tasks={shown} lookup={rowLookup} person={user} viewerId={viewer.id} closed={selection.state === 'done' || selection.state === 'cancelled'} empty={currentQuery.trim() ? 'По этому запросу задач нет.' : 'В этой категории задач пока нет.'} onOpen={onOpenTask} onOpenEmployee={id => onOpenEmployee(employeeTarget(id))} />
                </section>
              })}
            </>
          )}
        </section>
      )}
    </div>
  )
}
