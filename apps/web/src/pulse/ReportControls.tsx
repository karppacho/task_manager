import { useState } from 'react'
import { type PulseRangeFigures, type UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { noFilters, type QuickFilter, type Report, type Scope } from './reportModel'

export const sortFields = {
  load: { overdue: 'По просрочкам', load: 'По загрузке', inWork: 'В работе', waiting: 'Не взяты в работу', review: 'Ждут проверки', name: 'По имени' },
  results: { done: 'По выполненным', onTime: 'По числу сданных в срок', efficiency: 'По эффективности', reopened: 'По возвратам', dueMoved: 'По переносам', name: 'По имени' },
  rating: { place: 'По месту', points: 'По баллам', done: 'По выполненным', onTime: 'По числу сданных в срок', name: 'По имени' },
}
export type SortField = keyof typeof sortFields.load | keyof typeof sortFields.results | keyof typeof sortFields.rating
export const loadColumns = ['В работе', 'Не взяты в работу', 'Просрочено', 'Ждут проверки']
export const resultColumns = ['Выполнено', 'В срок', 'Возвраты', 'Переносы']
const quickLabels = { overdue: 'Просрочено', waiting: 'Не взяты в работу', overloaded: 'Перегружены' }

interface ControlsProps {
  report: Report
  sort: SortField
  onSort: (by: SortField) => void
  query: string
  onQuery: (text: string) => void
  lookup: Lookup
  people: UserDto[]
  scope: Scope
  onScope: (scope: Scope) => void
  quick: QuickFilter | null
  onClearQuick: () => void
  reset: () => void
}
export function ReportControls({ report, sort, onSort, query, onQuery, lookup, people, scope, onScope, quick, onClearQuick, reset }: ControlsProps) {
  const [open, setOpen] = useState(false)
  const units = new Set(people.map(person => person.unitId))
  const offices = new Set(people.map(person => person.officeId))
  const options = {
    unit: [...lookup.units.values()].filter(unit => units.has(unit.id)),
    office: [...lookup.offices.values()].filter(office => offices.has(office.id)),
    division: [...lookup.divisions.values()].filter(division => !division.archivedAt && people.some(user => user.divisionScope === 'all' || user.divisionIds.includes(division.id))),
  }
  const names = { unit: 'Все отделы', office: 'Все офисы', division: 'Все подразделения' }
  const filters = Object.keys(names) as (keyof Scope)[]
  const applied = filters.filter(key => scope[key])
  return <>
    <div className="report-tools">
      <label className="search" data-help="pulse.person">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
        <input type="search" placeholder="Найти сотрудника" aria-label="Найти сотрудника" value={query} onChange={event => onQuery(event.target.value)} />
      </label>
      <button type="button" className={'chip report-filter' + (open || applied.length ? ' is-active' : '')} onClick={() => setOpen(!open)} aria-expanded={open} aria-label="Фильтры команды">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 7h18M3 17h18M9 3v8m6 2v8"/></svg>
        <span>Фильтры</span>{applied.length > 0 && <b>{applied.length}</b>}
      </button>
      <label className="report-sort"><span aria-hidden="true">↑↓</span>
        <select aria-label="Сортировка" className="filter-choice" value={sort} onChange={event => onSort(event.target.value as SortField)}>
          {Object.entries(sortFields[report]).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {open && <div className="report-filters">
      {filters.map(key => <select key={key} className="filter-choice" aria-label={names[key]} value={scope[key]} onChange={event => onScope({ ...scope, [key]: event.target.value })}>
        <option value="">{names[key]}</option>
        {options[key].map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>)}
      <button type="button" className="chip" onClick={() => { onScope(noFilters); setOpen(false) }}>Сбросить</button>
    </div>}
    {(quick || applied.length > 0) && <div className="report-applied">
      {quick && <button className="chip chip-sm" type="button" onClick={onClearQuick}>{quickLabels[quick]} ×</button>}
      {applied.map(key => <button key={key} type="button" className="chip chip-sm" onClick={() => onScope({ ...scope, [key]: '' })}>{options[key].find(item => item.id === scope[key])?.name ?? names[key]} ×</button>)}
      <button className="link-button" type="button" onClick={reset}>Сбросить всё</button>
    </div>}
  </>
}

interface SummaryProps {
  load: boolean
  rows: PulseRangeFigures[]
  quick: QuickFilter | null
  onQuick: (quick: QuickFilter | null) => void
}
export function ReportSummary({ load, rows, quick, onQuick }: SummaryProps) {
  const sum = (pick: (row: PulseRangeFigures) => number) => rows.reduce((total,row) => total + pick(row), 0)
  const done = sum(row => row.period.done), onTime = sum(row => row.period.doneOnTime)
  const busy = rows.filter(row => row.load.level === 'overloaded').length
  const metrics = load ? [sum(row => row.now.inWork), sum(row => row.now.waiting), sum(row => row.now.overdue), sum(row => row.now.review)]
    : [done, done ? Math.round(onTime * 100 / done) + '%' : '—', sum(row => row.period.reopened), sum(row => row.period.dueMoved)]
  const toggle = (id: QuickFilter) => onQuick(quick === id ? null : id)
  const [info, setInfo] = useState(false)
  return <section className="card report-summary" aria-label={load ? 'Нагрузка команды' : 'Результаты команды'}>
    <div className="report-stats">{(load ? loadColumns : resultColumns).map((label, index) => {
      const key = !load ? null : index === 1 ? 'waiting' : index === 2 ? 'overdue' : null
      const value = <><span>{label}</span><strong className={key === 'overdue' && metrics[index] ? 'report-red' : undefined}>{metrics[index]}
        {!load && index === 1 && done > 0 && <small>{onTime} из {done}</small>}</strong></>
      return key ? <button type="button" key={label} aria-pressed={quick === key} onClick={() => toggle(key)}>{value}</button> : <div key={label}>{value}</div>
    })}</div>
    {load && <><div className="report-load-line">
      <button type="button" aria-pressed={quick === 'overloaded'} onClick={() => toggle('overloaded')}>Перегружены <b>{busy} из {rows.length}</b></button>
      <button type="button" className="report-info" aria-expanded={info} aria-label="Как считаем нагрузку" onClick={() => setInfo(!info)}>ⓘ <span>Как считаем</span></button>
    </div>
    {info && <p className="muted">Общая задача учитывается у каждого ответственного. Сумма по людям может быть больше числа задач. Просроченные могут быть и в работе, и среди ещё не взятых. Ждут проверки те, по которым уже сдан результат.</p>}</>}
  </section>
}
