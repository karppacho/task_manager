import type { EmployeeTasksReadResponse, EmployeeTaskState, UserDto } from '@task-manager/shared/model'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { fullName } from '../workspace'
import { EfficiencyRing } from '../pulse/EfficiencyRing'
import type { EfficiencyDetails } from '../pulse/employeeEfficiency'
import { EMPLOYEE_CATEGORIES, employeeTarget, type EmployeeTarget } from './employeeNavigation'

export function TeamTreeCard({ user, parentId, root, anchor, found, selected, reportCount, expanded, searching, metrics, efficiency, state, onToggle, onOpen }: {
  user: UserDto
  parentId: string | null
  root: boolean
  anchor?: string
  found: boolean
  selected: boolean
  reportCount: number
  expanded: boolean
  searching: boolean
  metrics: EmployeeTasksReadResponse['employees'][number] | undefined
  efficiency?: EfficiencyDetails
  state: EmployeeTaskState
  onToggle: () => void
  onOpen: (target: EmployeeTarget) => void
}) {
  const name = fullName(user)
  return <article className={`person-card${root ? ' root-person' : ''}${found ? ' is-match' : ''}${selected ? ' is-selected' : ''}${user.disabled ? ' is-disabled' : ''}`}
    data-person-id={user.id} data-parent-id={parentId ?? ''} data-help={anchor} onClick={event => {
      if (!(event.target as HTMLElement).closest('button')) onOpen(employeeTarget(user.id, { state }))
    }}>
    <PersonActionRow className="person-open" employeeId={user.id} label={`Открыть сотрудника: ${name}`} title={name} onSelect={() => onOpen(employeeTarget(user.id, { state }))}>
      <Avatar user={user} />
      <span className="node-identity">
        <span className={efficiency ? 'efficiency-name' : undefined}>
          <span className="node-name">{name}</span>
          <EfficiencyRing details={efficiency} name={name} size="tree" />
        </span>
        <span className="node-role">{user.jobTitle || 'Роль не указана'}</span>
        {user.disabled && <span className="tag tag-cancelled">Отключён</span>}
      </span>
    </PersonActionRow>
    <div className="node-metrics">{EMPLOYEE_CATEGORIES.map(({ id, label }) => {
      const count = metrics ? new Set(metrics.taskIds[id]).size : null
      return <button type="button" className="category-button" key={id} data-category={id} data-employee-id={user.id}
        aria-label={`${name}: ${label}, ${count ?? 'данные недоступны'}`} onClick={() => onOpen(employeeTarget(user.id, { state, category: id }))}>
        <span className={id === 'common' ? 'tag task-card-shared' : 'category-name'}>{label}</span><span className="category-value" data-count={count ?? undefined}>{count ?? '—'}</span>
      </button>
    })}</div>
    {reportCount > 0 && <button type="button" className="node-toggle" data-toggle-id={user.id} disabled={searching} aria-expanded={expanded}
      aria-label={`${expanded ? 'Свернуть' : 'Развернуть'}: ${name}`} onClick={onToggle}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      <span>{reportCount} {reportCount === 1 ? 'подчинённый' : 'подчинённых'}</span>
    </button>}
  </article>
}
