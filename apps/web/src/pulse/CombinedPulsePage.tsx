import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { canSeePulse, LOAD_LEVEL_LABELS, RATING_PRINCIPLES, RATING_RULES, type PeriodSelection, type PulseRangeFigures, type RatingRangeDto, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { AvatarImage } from '../components/TaskParts'
import { PollCard } from '../components/RatingPage'
import { ErrorNote } from '../components/ui'
import { employeeTarget, type EmployeeTarget } from '../people/employeeNavigation'
import { useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { fullName, type Lookup } from '../workspace'
import { useCombinedAnalytics } from './useCombinedAnalytics'
import { EfficiencyRing } from './EfficiencyRing'
import { useEmployeeEfficiency } from './employeeEfficiency'
import { inScope, matchesQuickFilter, noFilters, type Report, type QuickFilter } from './reportModel'
import { dayLabel, LoadDetails, periodLabel, ResultsDetails } from './ReportDetails'
import { loadColumns, ReportControls, ReportSummary, resultColumns, type SortField } from './ReportControls'
import './pulse.css'
import './combinedPulse.css'

export interface CombinedPulsePageProps {
  workspace: WorkspaceDto
  lookup: Lookup
  viewer: UserDto
  selection: PeriodSelection
  onPeriodChange: (selection: PeriodSelection) => void
  periodControl: ReactNode
  initialTab?: 'pulse' | 'rating'
  onOpenEmployee: (target: EmployeeTarget) => void
  onOpenTask: (taskId: string) => void
}

const reports = {
  load: { title: 'Нагрузка', anchor: 'nav.pulse-load' },
  results: { title: 'Результаты', anchor: 'nav.pulse-results' },
  rating: { title: 'Рейтинг', anchor: 'nav.pulse-rating' },
}
const ratingColumns = ['Выполнено', 'В срок', 'Баллы']
const byName = (a: UserDto, b: UserDto) => fullName(a).localeCompare(fullName(b), 'ru')
const shortLabels: Record<string, string> = { 'Не взяты в работу': 'Не взяты', 'Просрочено': 'Просрок', 'Ждут проверки': 'На проверке' }

function Numbers({ labels, values }: { labels: string[]; values: ReactNode[] }) {
  return <div className="report-numbers">{labels.map((label, index) =>
    <div key={label}><span>{shortLabels[label] ?? label}</span>{values[index]}</div>)}</div>
}

function RatingResults({ data, lookup, audience, users, viewerId, open, sort }: {
  data: RatingRangeDto; lookup: Lookup; audience: string; users: Set<string>; viewerId: string; open: (id: string) => void; sort: SortField
}) {
  const ranked = data.rows.flatMap(row => {
    const user = lookup.users.get(row.userId)
    return user && users.has(user.id) ? [{ user, row }] : []
  })
  // Filter the published ranking without renumbering places or recomputing points.
  ranked.sort((a,b) => {
    if (sort === 'name') return byName(a.user, b.user)
    if (sort === 'done') return b.row.done - a.row.done
    if (sort === 'onTime') return b.row.doneOnTime - a.row.doneOnTime
    if (sort === 'points') return b.row.points - a.row.points
    return a.row.place - b.row.place
  })
  const unranked = data.noTasks.flatMap(id => {
    const user = lookup.users.get(id)
    return user && users.has(id) ? [user] : []
  })
  return <section className="card report-table report-rating" aria-label="Рейтинг команды">
    <div className="report-caption"><h3>Места в команде · {ranked.length}</h3>
      <span>{audience} · всего баллов {data.rows.reduce((n,row) => n + row.points, 0)}</span>
    </div>
    {!!ranked.length && <div className="report-line report-labels" aria-hidden="true"><span>Сотрудник</span><div className="report-numbers">{ratingColumns.map(label => <div key={label}>{label}</div>)}</div></div>}
    {ranked.map(({ user, row }) => <div key={user.id} className="report-line" aria-current={user.id === viewerId ? 'true' : undefined}>
      <div className="report-identity">
        <b className="report-place">{row.place}</b><AvatarImage user={user} />
        <button type="button" className="report-link" onClick={() => open(user.id)}>{fullName(user)}</button>
      </div>
      <Numbers labels={ratingColumns} values={[row.done, row.doneOnTime + ' из ' + row.done, <b className={row.points < 0 ? 'report-red' : 'report-points'}>{row.points}</b>]} />
    </div>)}
    {!ranked.length && <p className="report-empty">{data.rows.length ? 'По заданным условиям мест в рейтинге нет.' : 'За этот период пока никто не получил баллов.'}</p>}
    {!!unranked.length && <details className="report-unranked"><summary>Без задач за период · {unranked.length}</summary>
      {unranked.map(user => <button key={user.id} className="report-link" type="button" onClick={() => open(user.id)}>{fullName(user)} →</button>)}
    </details>}
  </section>
}

function Weekly({ workspace, lookup, open }: { workspace: WorkspaceDto; lookup: Lookup; open: (id: string) => void }) {
  const latest = workspace.weeklyAwards
  const colleague = latest?.result.colleagues && lookup.users.get(latest.result.colleagues.userId)
  return <div className="report-awards">
    <details className="card"><summary>Пятёрка недели <span>{latest ? dayLabel(latest.result.from) + ' — ' + dayLabel(latest.result.to) : 'Ожидаем публикацию'}</span></summary>
      {latest ? <>
        <ol>{latest.result.rows.map(row => {
          const user = lookup.users.get(row.userId)
          return user && <li key={user.id}><button type="button" className="report-link" onClick={() => open(user.id)}>{fullName(user)}</button> · {row.points}</li>
        })}</ol>
        {colleague && <p>Выбор коллег · {fullName(colleague)}</p>}
        <p>Опубликовано {new Date(latest.publishedAt).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })}</p>
      </> : <p>Итоги недели ещё не опубликованы.</p>}
    </details>
    <details className="card" data-help="rating.info"><summary>Как начисляются баллы</summary>
      <p>Баллы за выполнение появляются после проверки и относятся к периоду последней сдачи. У просрочки, возврата, переноса срока и позднего принятия свои даты.</p>
      {RATING_PRINCIPLES.map(text => <p key={text}>{text}</p>)}
      <dl>{RATING_RULES.map(rule => <div key={rule.event}><dt>{rule.event}</dt><dd>{rule.points}</dd></div>)}</dl>
    </details>
  </div>
}

function score(figures: PulseRangeFigures, sort: SortField, efficiency: number | null | undefined) {
  switch (sort) {
    case 'load': return figures.load.score
    case 'overdue': case 'waiting': case 'inWork': case 'review': return figures.now[sort]
    case 'done': case 'reopened': case 'dueMoved': return figures.period[sort]
    case 'onTime': return figures.period.doneOnTime
    case 'efficiency': return efficiency ?? -1
    default: return 0
  }
}

/** Navigation keeps this component mounted behind an employee card. Only the open row requests a comparison. */
export function CombinedPulsePage({ workspace, lookup, viewer, selection, periodControl, initialTab, onOpenEmployee, onOpenTask }: CombinedPulsePageProps) {
  const content = useContentGeneration(), session = sessionRevision()
  const accessKey = JSON.stringify({ viewer, users: workspace.users, units: workspace.units, divisions: workspace.divisions })
  const permitted = useMemo(() => [...lookup.users.values()].filter(user => !user.disabled && canSeePulse(lookup.org, viewer, user.id)), [lookup, viewer])
  const { rating, pulse, retry } = useCombinedAnalytics(workspace, accessKey, selection, permitted.map(user => user.id).sort())
  const efficiency = useEmployeeEfficiency(workspace, lookup, viewer)
  const [report, setReport] = useState<Report>(initialTab === 'rating' ? 'rating' : 'load')
  const [sorts, setSorts] = useState<Record<Report, SortField>>({ load: 'overdue', results: 'done', rating: 'place' })
  const [selected, setSelected] = useState('')
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState(noFilters)
  const [quick, setQuick] = useState<QuickFilter | null>(null)
  const [pollActive, setPollActive] = useState(false)
  const [voted, setVoted] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const selectedRow = useRef<HTMLElement>(null)
  // Switching reports can move the same person to a different position in the sorted list.
  useEffect(() => {
    if (selected) selectedRow.current?.scrollIntoView?.({ block: 'nearest' })
  }, [report, selected])
  const load = report === 'load', ranking = report === 'rating'
  const sort = sorts[report]
  const open = (id: string) => onOpenEmployee(employeeTarget(id))
  const state = ranking ? rating : pulse
  const pollKey = JSON.stringify([viewer.id, accessKey, session, content])
  const root = workspace.tree?.rootId ? lookup.users.get(workspace.tree.rootId) : undefined
  const audience = root ? 'Направление · ' + fullName(root) : 'Вся компания'
  const queryText = query.trim().toLocaleLowerCase('ru')
  const matches = (user: UserDto) => fullName(user).toLocaleLowerCase('ru').includes(queryText)
  const rows = (pulse.data?.people ?? []).flatMap(figures => {
    const user = lookup.users.get(figures.userId)
    return user && !user.disabled && canSeePulse(lookup.org, viewer, user.id) && inScope(user, filters) ? [{ figures, user }] : []
  })
  const metric = (f: PulseRangeFigures) => score(f, sort, efficiency.get(f.userId)?.person.percent)
  const shown = rows.filter(({ figures, user }) => matches(user) && matchesQuickFilter(figures, quick))
    .sort((a,b) => metric(b.figures) - metric(a.figures) || byName(a.user, b.user))
  // The rating response has a different audience. Never use its ids to fetch employee reports.
  const ratingPeople = ranking && rating.data ? [...rating.data.rows.map(row => row.userId), ...rating.data.noTasks].flatMap(id => {
    const user = lookup.users.get(id)
    return user ? [user] : []
  }) : []
  const reset = () => { setFilters(noFilters); setQuery(''); setQuick(null) }
  const choose = (value: Report, employee = '') => { setReport(value); setQuick(null); setSelected(employee) }
  const toggle = (id: string) => setSelected(value => value === id ? '' : id)
  const columns = load ? loadColumns : resultColumns

  return <section className="combined-pulse" aria-label="Пульс и рейтинг">
    <h1 className="report-title"><span className="marker">Пульс</span></h1>
    <div className="report-head">
      <div className="segmented report-tabs" role="group" aria-label="Отчёты Пульса">
        {(Object.keys(reports) as Report[]).map(id => <button key={id} type="button" aria-pressed={id === report}
          data-help={reports[id].anchor} className={id === report ? 'is-active' : ''} onClick={() => choose(id)}>
          {reports[id].title}{id === 'rating' && pollActive && <span className="report-poll-dot" role="img" aria-label="Открыто голосование" />}</button>)}
      </div>
      {!load && <div className="report-period" data-help="rating.period">{periodControl}</div>}
    </div>
    <div className="report-caption"><h2 ref={heading} tabIndex={-1}>{load ? 'Команда сейчас' : ranking ? 'Рейтинг команды' : 'Результаты команды'}</h2>
      <span>{load ? lookup.now.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) + ' МСК' : periodLabel(selection)}</span>
    </div>

    {!DEMO && <div hidden={!ranking} className="report-poll">
      <PollCard key={pollKey} users={workspace.users} me={viewer} onAvailable={setPollActive}
        onVoted={() => { setVoted(true); heading.current?.focus({ preventScroll: true }) }} />
      {voted && !pollActive && <p role="status">Ваш голос учтён.</p>}
    </div>}
    {ranking && (DEMO ? <p className="muted">Демо · баллы за выполнение в срок, с опозданием и за возвраты по учебной истории.</p> : <Weekly workspace={workspace} lookup={lookup} open={open} />)}
    {state.error != null && <div className="card report-error" role="status">
      <ErrorNote error={state.error} /><button className="chip" type="button" onClick={retry}>Повторить загрузку</button>
    </div>}
    {state.loading && <p className="card report-empty" role="status">Загружаем отчёт…</p>}
    {!ranking && pulse.data && <ReportSummary rows={rows.map(row => row.figures)} load={load} quick={quick} onQuick={setQuick} />}

    <ReportControls report={report} query={query} onQuery={setQuery} lookup={lookup} people={ranking ? ratingPeople : permitted}
      sort={sort} onSort={by => setSorts({ ...sorts, [report]: by })} scope={filters} onScope={setFilters}
      quick={quick} onClearQuick={() => setQuick(null)} reset={reset} />
    {ranking && rating.data && <RatingResults data={rating.data} lookup={lookup} viewerId={viewer.id} sort={sort} audience={audience}
      users={new Set(ratingPeople.filter(person => inScope(person, filters) && matches(person)).map(person => person.id))} open={open} />}
    {!ranking && pulse.data && <section className="card report-table">
      <div className="report-caption"><h3>Сотрудники · {shown.length}</h3><span>{load ? 'Доступная команда' : 'Эффективность за 30 дней'}</span></div>
      {shown.length ? <div className="report-line report-labels" aria-hidden="true">
        <span>Сотрудник</span><span>{load ? 'Загрузка' : 'Эффективность'}</span>
        <div className="report-numbers">{columns.map(label => <div key={label}>{label}</div>)}</div>
      </div> : <div className="report-empty" data-help="pulse.block">Сотрудников не найдено. <button className="link-button" type="button" onClick={reset}>Сбросить фильтры</button></div>}
      {shown.map(({ user, figures }, index) => {
        const { now, period } = figures
        const expanded = user.id === selected
        return <article className="report-entry" key={user.id} ref={expanded ? selectedRow : null}>
          <div className="report-line" data-help={index === 0 ? 'pulse.block' : undefined}>
            <div className="report-identity">
              <AvatarImage user={user} />
              <div><button type="button" className="report-link" onClick={() => open(user.id)}>{fullName(user)}</button>
                <small>{lookup.units.get(user.unitId ?? '')?.name ?? user.jobTitle}{user.id === viewer.id && ' · это вы'}</small>
              </div>
            </div>
            <div className="report-badge">{load
              ? <span className={'pulse-load is-' + figures.load.level}>{LOAD_LEVEL_LABELS[figures.load.level]}</span>
              : <EfficiencyRing details={efficiency.get(user.id)} name={fullName(user)} />}</div>
            <Numbers labels={columns} values={load ? [now.inWork, now.waiting,
              now.overdue ? <b className="report-red">{now.overdue}</b> : 0, now.review] :
              [period.done, period.done ? period.doneOnTime + ' из ' + period.done : '—', period.reopened, period.dueMoved]} />
            <button type="button" className="report-expand" aria-expanded={expanded} aria-label={(expanded ? 'Свернуть' : 'Подробнее') + ' · ' + fullName(user)} onClick={() => toggle(user.id)}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M3 6l5 5 5-5"/></svg>
            </button>
          </div>
          {expanded && <div className="report-details">
            {load ? <LoadDetails figures={figures} user={user} lookup={lookup} onOpenTask={onOpenTask} /> :
              <ResultsDetails figures={figures} selection={selection} today={lookup.today} />}
            <div className="report-actions"><button type="button" className="chip chip-sm" onClick={() => open(user.id)}>Открыть карточку →</button>
              {load && <button type="button" className="chip chip-sm" onClick={() => choose('results', user.id)}>Результаты →</button>}
            </div>
          </div>}
        </article>
      })}
    </section>}
    {!ranking && <p className="muted report-foot">{load ? 'Задача с несколькими ответственными учитывается у каждого из них.' :
      '«В срок» учитывает своевременность сдачи. Для эффективности важна также сдача с первого раза. Доступны результаты только по вашей команде.'}</p>}
  </section>
}
