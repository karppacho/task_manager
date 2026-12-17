import { useEffect, useRef, useState } from 'react'
import type { DailyReportDay } from '@task-manager/shared/model'
import { ErrorNote, Field, Sheet } from '../components/ui'
import { DailyReportContent, reportDate } from './DailyReportContent'
import { DAILY_REPORTS_TITLE, dailyReportsApi } from './dailyReportsApi'
import { useLive } from './useLive'
import './dailyReports.css'

export function DailyReportsEmployeeHistory({ userId, name }: { userId: string; name: string }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  return <>
    <button ref={trigger} className="btn btn-secondary" type="button" onClick={() => setOpen(true)}>{DAILY_REPORTS_TITLE}</button>
    {open && <Sheet title={DAILY_REPORTS_TITLE} caption={name} onClose={close}>
      <HistoryByDate userId={userId} />
    </Sheet>}
  </>
}

function HistoryByDate({ userId }: { userId: string }) {
  const [days, setDays] = useState<DailyReportDay[] | null>(null)
  const [date, setDate] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const refresh = () => { setDays(null); setRevision(current => current + 1) }
  useLive(event => {
    if (event.type === 'directory.changed' || event.type === 'tasks.resync' || event.type === 'data.changed' || event.type === 'task.removed') refresh()
  }, { onReconnect: refresh })

  useEffect(() => {
    const controller = new AbortController()
    setError(null)
    dailyReportsApi.employeeHistory(userId, controller.signal).then(result => {
      if (!controller.signal.aborted) setDays(result)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause)
    })
    return () => controller.abort()
  }, [revision, userId])

  const shown = days?.filter(day => day.report && (!date || date === day.date))
  return <>
    <Field label="Дата отчёта">
      <input className="input" type="date" value={date} onChange={event => setDate(event.target.value)} />
    </Field>
    {error != null ? <><ErrorNote error={error} /><button className="link-button" type="button" onClick={refresh}>Повторить загрузку</button></>
      : !shown ? <p role="status">Загружаем отчёты…</p>
        : shown.length === 0 ? <p role="status">{date ? 'За эту дату отчёта нет.' : 'Отправленных отчётов пока нет.'}</p>
          : shown.map(day => day.report && <section key={day.date} className="daily-report-history-entry">
            <h3><time dateTime={day.date}>{reportDate(day.date)}</time></h3>
            <DailyReportContent report={day.report} />
          </section>)}
  </>
}
