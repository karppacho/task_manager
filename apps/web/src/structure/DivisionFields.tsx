import { useState } from 'react'
import type { DepartmentDivisions, DivisionDto, EmployeeDivisions, TaskDivision } from '@task-manager/shared/model'
import { Field } from '../components/ui'
import { membershipFrom, taskDivisionFrom, taskDivisionValue } from './model'
import './structure.css'
export function IdChoices({
  items,
  value,
  onChange,
  label,
  admin = false
}: {
  items: readonly {
    id: string
    name: string
    archivedAt?: string | null
  }[]
  value: string[]
  onChange: (ids: string[]) => void
  label: string
  admin?: boolean
}) {
  const [query, setQuery] = useState('')
  const shown = items.filter(item => (!item.archivedAt || value.includes(item.id)) && item.name.toLocaleLowerCase('ru').includes(query.toLocaleLowerCase('ru')))
  return (
    <fieldset className={`structure-choices${admin ? ' structure-admin-choices' : ''}`}>
      <legend className="field-label">{label}</legend>
      {admin && <p className="structure-choice-count">Выбрано: <strong>{value.length}</strong></p>}
      <input type="search" className="input" aria-label={`Найти: ${label}`} placeholder="Найти по названию" value={query} onChange={e => setQuery(e.target.value)} />
      <div className="structure-choice-list">
        {shown.map(item => (
          <label className={`check-row${admin && value.includes(item.id) ? ' is-selected' : ''}`} key={item.id}>
            <input type="checkbox" checked={value.includes(item.id)} onChange={e => onChange(e.target.checked ? [...value, item.id] : value.filter(id => id !== item.id))} />
            {admin ? <span>{item.name}{item.archivedAt ? ' · архив' : ''}</span> : <>{item.name}{item.archivedAt ? ' · архив' : ''}</>}
          </label>
        ))}
      </div>
      {value.filter(id => !items.some(item => item.id === id)).map(id => (
        <label className={`check-row${admin ? ' is-selected' : ''}`} key={id}>
          <input type="checkbox" checked onChange={() => onChange(value.filter(item => item !== id))} />
          {admin ? <span>Недоступная запись — снимите выбор</span> : 'Недоступная запись — снимите выбор'}
        </label>
      ))}
    </fieldset>
  )
}
export function MembershipField({
  value,
  onChange,
  divisions,
  department = false,
  admin = false
}: {
  value: EmployeeDivisions | DepartmentDivisions
  onChange: (value: EmployeeDivisions) => void
  divisions: readonly DivisionDto[]
  department?: boolean
  admin?: boolean
}) {
  return (
    <div className="form">
      <Field label={department ? 'Охват отдела' : 'Подразделения'} hint="«Все подразделения» включает и новые направления, которые появятся позже.">
        <select className="input" value={value.divisionScope} onChange={e => onChange(membershipFrom(e.target.value as EmployeeDivisions['divisionScope'], value.divisionIds))}>
          {!department && <option value="unspecified">Не указано</option>}
          <option value="selected">Выбранные подразделения</option>
          <option value="all">Все подразделения</option>
        </select>
      </Field>
      {value.divisionScope === 'selected' && (
        <IdChoices admin={admin} label="Выберите подразделения" items={divisions} value={value.divisionIds} onChange={ids => onChange({ divisionScope: 'selected', divisionIds: ids })} />
      )}
    </div>
  )
}
export function TaskDivisionField({
  value,
  onChange,
  divisions,
  original
}: {
  value: TaskDivision
  onChange: (value: TaskDivision) => void
  divisions: readonly DivisionDto[]
  original?: TaskDivision
}) {
  const current = taskDivisionValue(value)
  const invalid = value.divisionScope === 'division' && (!divisions.some(item => item.id === value.divisionId) || divisions.some(item => item.id === value.divisionId && item.archivedAt && original?.divisionId !== item.id))
  return (
    <Field label="Подразделение задачи" hint="Для какого направления выполняется работа. Не зависит от ответственного.">
      <select className="input" value={current} onChange={e => onChange(taskDivisionFrom(e.target.value))}>
        <option value="unspecified">Не указано</option>
        <option value="company">Общая задача компании</option>
        {divisions.filter(item => !item.archivedAt || original?.divisionId === item.id).map(item => (
          <option key={item.id} value={item.id}>{item.name}{item.archivedAt ? ' · архив' : ''}</option>
        ))}
        {invalid && <option value={current} disabled>Подразделение недоступно или архивировано — выберите другое</option>}
      </select>
      {invalid && <span className="error-note" role="alert">Выберите действующее подразделение. Сохранить этот выбор нельзя.</span>}
    </Field>
  )
}
export function DivisionFilters({
  divisions,
  employee,
  task,
  company,
  onEmployee,
  onTask,
  onCompany
}: {
  divisions: readonly DivisionDto[]
  employee: string | null
  task: string | null
  company: boolean
  onEmployee?: (id: string | null) => void
  onTask?: (id: string | null) => void
  onCompany?: (value: boolean) => void
}) {
  const select = (label: string, value: string | null, change: (id: string | null) => void) => (
    <Field label={label}>
      <select className="input" value={value ?? ''} onChange={e => change(e.target.value || null)}>
        <option value="">Все</option>
        {divisions.filter(item => !item.archivedAt).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </Field>
  )
  return (
    <div className="field-row structure-filters">
      {onEmployee && select('Сотрудники подразделения', employee, onEmployee)}
      {onTask && select('Подразделение задачи', task, onTask)}
      {task && onCompany && (
        <label className="check-row">
          <input type="checkbox" checked={company} onChange={e => onCompany(e.target.checked)} />
          Включить общие
        </label>
      )}
    </div>
  )
}
