import { useEffect, useMemo, useState } from 'react'
import { canSeePulse, type PulseDto, type PulseFigures, type UserDto } from '@task-manager/shared/model'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { ErrorNote } from '../components/ui'
import { HelpButton } from '../help/HelpButton'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { fullName, type Lookup } from '../workspace'
import { pulseApi } from './api'
import { formatMinutes } from './format'
import { PeriodBar, usePulseRange } from './PeriodBar'
import { LoadBadge } from './PulseFiguresView'
import './pulse.css'
import { useContentGeneration } from '../personalData'

export interface PulsePageProps {
  users: UserDto[]
  me: UserDto
  lookup: Lookup
}

/** One column: the label and what a row shows. How each is counted is in «Помощь» (the «?» next to the period). */
const COLUMNS: { key: string; label: string; value: (f: PulseFigures) => string; danger?: (f: PulseFigures) => boolean }[] = [
  { key: 'work', label: 'В работе', value: (f) => String(f.now.inWork) },
  { key: 'wait', label: 'Ждут принятия', value: (f) => String(f.now.waiting) },
  { key: 'late', label: 'Просрочено', value: (f) => String(f.now.overdue), danger: (f) => f.now.overdue > 0 },
  { key: 'done', label: 'Выполнено', value: (f) => String(f.period.done) },
  { key: 'ontime', label: 'В срок', value: (f) => `${f.period.doneOnTime} из ${f.period.done}` },
  { key: 'time', label: 'До завершения', value: (f) => formatMinutes(f.period.avgCompletionMinutes) },
  { key: 'react', label: 'Реакция', value: (f) => formatMinutes(f.period.avgReactionMinutes) },
  { key: 'back', label: 'Возвраты', value: (f) => String(f.period.reopened) },
  { key: 'moved', label: 'Переносы', value: (f) => String(f.period.dueMoved) },
]

/** What a «Помощь» tour points at in the table: its first row stands for all of them (a long table leaves no room beside it for a hint). */
const FIRST_ROW = { anchor: 'pulse.person' }

/** «Пульс»: everyone whose pulse the viewer sees, in one table; a name opens the employee card. */
export function PulsePage({ me, lookup }: PulsePageProps) {
  const content = useContentGeneration()
  const [range, setRange] = usePulseRange()
  const [data, setData] = useState<PulseDto | null>(null)
  const [error, setError] = useState<unknown>(null)
  const open = useOpenEmployee()

  // The demo build has no server to say who is visible: the same rule runs here.
  const demoIds = useMemo(
    () => [...lookup.users.values()].filter((user) => !user.disabled && canSeePulse(lookup.org, me, user.id)).map((user) => user.id),
    [lookup, me],
  )

  useEffect(() => {
    let current = true
    setData(null)
    setError(null)
    pulseApi
      .table(range.period, range.at, demoIds)
      .then((next) => current && setData(next))
      .catch((e: unknown) => current && setError(e))
    return () => {
      current = false
    }
  }, [range.period, range.at, demoIds, content])

  const shown = data && data.period === range.period ? data : null
  // The busiest first: a manager looks for who is overloaded.
  const rows = useMemo(
    () =>
      (shown?.people ?? [])
        .flatMap((figures) => {
          const user = lookup.users.get(figures.userId)
          return user ? [{ figures, user }] : []
        })
        .sort((a, b) => b.figures.load.score - a.figures.load.score || fullName(a.user).localeCompare(fullName(b.user), 'ru')),
    [shown, lookup],
  )

  return (
    <>
      <header className="page-head">
        <div className="page-head-title">
          <span className="mono-label with-checker">Команда</span>
          <h1>
            <span className="marker">Пульс</span>
          </h1>
        </div>
      </header>

      <PeriodBar
        range={range}
        onChange={setRange}
        help={<HelpButton className="pulse-info" topic="pulse" questionId="pulse-how" me={me} lookup={lookup} aria-label="Как считается пульс" />}
      />
      <ErrorNote error={error} />
      {!shown && !error && <p className="card pulse-empty">Считаем…</p>}
      {shown && rows.length === 0 && <p className="card pulse-empty">Пока некого показать.</p>}
      {shown && rows.length > 0 && (
        <div className="card pulse-table-card">
          <table className="pulse-table">
            <thead>
              <tr>
                <th scope="col">Сотрудник</th>
                <th scope="col">Загрузка</th>
                {COLUMNS.map((column) => (
                  <th key={column.key} scope="col">
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ figures, user }, index) => (
                <tr key={user.id} className={user.id === me.id ? 'is-me' : undefined} data-help={index === 0 ? FIRST_ROW.anchor : undefined}>
                  <th scope="row" className="pulse-person">
                    <PersonActionRow className="pulse-open" label={`Открыть Пульс: ${fullName(user)}`} onSelect={() => open(user.id)}>
                      <Avatar user={user} small />
                      <span>{fullName(user)}</span>
                    </PersonActionRow>
                  </th>
                  <td data-label="Загрузка">
                    <LoadBadge load={figures.load} />
                  </td>
                  {COLUMNS.map((column) => (
                    <td key={column.key} data-label={column.label} className={column.danger?.(figures) ? 'is-danger' : undefined}>
                      {column.value(figures)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
