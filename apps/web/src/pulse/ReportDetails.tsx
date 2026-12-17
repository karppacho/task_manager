import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PeriodSelection, PulseRangeFigures, UserDto } from '@task-manager/shared/model'
import { sessionRevision } from '../pwa/session'
import { useContentGeneration } from '../personalData'
import { fullName, type Lookup } from '../workspace'
import { pulseApi } from './api'
import { DoneChart, ReactionChart } from './PulseChart'
import { formatMinutes } from './format'
import { isLastMonthWindow, previousPeriod, visibleOverdue } from './reportModel'

export const dayLabel = (day: string) => day.split('-').reverse().join('.')
export const periodLabel = (selection: PeriodSelection) => selection.kind === 'all' ? 'Всё время' : dayLabel(selection.from) + ' — ' + dayLabel(selection.to)

function PreviousResult({ userId, selection }: { userId: string; selection: PeriodSelection }) {
  const period = previousPeriod(selection)
  const from = period?.from, to = period?.to
  const revision = sessionRevision(), generation = useContentGeneration()
  const [result, setResult] = useState<{ key: string; done?: number }>()
  const key = JSON.stringify([userId, from, to, generation, revision])
  useEffect(() => {
    if (!from || !to) return
    const controller = new AbortController()
    void pulseApi.personForPeriod(userId, { kind: 'range', from, to }, controller.signal).then(data => {
      if (!controller.signal.aborted && data.person.userId === userId) setResult({ key, done: data.person.period.done })
    }).catch(() => { if (!controller.signal.aborted) setResult({ key }) })
    return () => controller.abort()
  }, [from, to, userId, key])
  if (!period) return null
  return <div><dt>Выполнено за предыдущий период<small>{periodLabel(period)}</small></dt>
    <dd>{result?.key === key ? result.done ?? 'Нет данных' : '…'}</dd></div>
}

export function ResultsDetails({ figures, selection, today }: { figures: PulseRangeFigures; selection: PeriodSelection; today: string }) {
  const [mode, setMode] = useState<'done' | 'reaction'>('done')
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const update = () => { if (element.clientWidth) setWidth(element.clientWidth) }
    const observer = new ResizeObserver(update)
    update()
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <div className="report-dynamics">
    <div><h3>Динамика</h3>
      <dl>
        <div><dt>Среднее время выполнения</dt><dd>{formatMinutes(figures.period.avgCompletionMinutes)}</dd></div>
        <div><dt>Среднее время реакции</dt><dd>{formatMinutes(figures.period.avgReactionMinutes)}</dd></div>
        <PreviousResult userId={figures.userId} selection={selection} />
        {!isLastMonthWindow(selection, today) && <div><dt>В срок за последние 30 дней</dt><dd>{figures.last30.doneOnTime} из {figures.last30.done}</dd></div>}
      </dl>
    </div>
    <div ref={host} className="report-chart">
      <div className="report-chart-head"><h3>8 недель</h3><div className="segmented" role="group" aria-label="График">
        {(['done', 'reaction'] as const).map(value => <button key={value} type="button" className={value === mode ? 'is-active' : ''} aria-pressed={mode === value} onClick={() => setMode(value)}>{value === 'done' ? 'Выполнение' : 'Реакция'}</button>)}
      </div></div>
      {mode === 'done' ? <DoneChart weeks={figures.weeks} width={width} height={145} /> : <ReactionChart weeks={figures.weeks} width={width} height={145} />}
      <p className="muted">{mode === 'done' ? 'Светлый столбик — выполнено, тёмная часть — в срок.' : 'Среднее время реакции в рабочее время.'} По {dayLabel(selection.kind === 'all' ? today : selection.to)}.</p>
    </div>
  </div>
}

export function LoadDetails({ user, lookup, figures, onOpenTask }: {
  user: UserDto; lookup: Lookup; figures: PulseRangeFigures; onOpenTask: (id: string) => void
}) {
  const overdue = visibleOverdue([...lookup.tasks.values()], user.id, lookup.now)
  return <>
    <p>{user.jobTitle} · Открытых задач {figures.load.open} · Баллы загрузки {figures.load.score}</p>
    {figures.now.overdue > 0 && <div className="report-overdue">
      <h3>Просроченные задачи · {fullName(user)}</h3>
      {overdue.map(task => <button key={task.id} className="report-link" type="button" onClick={() => onOpenTask(task.id)}>{task.title} →</button>)}
      {overdue.length < figures.now.overdue && <p className="muted">В списке показаны только доступные вам задачи, загруженные в рабочее пространство.</p>}
    </div>}
  </>
}
