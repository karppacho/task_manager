import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DailyReportDay, DailyReportsResponse, DailyReportTaskRef, SaveDailyReportInput, UserDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import { useAppActions } from '../appActions'
import { AvatarImage } from '../components/TaskParts'
import { ErrorNote } from '../components/ui'
import { onContentChange } from '../personalData'
import { DailyReportContent, ReportAvatar, ReportIcon, reportDate, reportTime } from './DailyReportContent'
import { DailyReportEditor } from './DailyReportEditor'
import { DAILY_REPORTS_TITLE, dailyReportsApi } from './dailyReportsApi'
import { formatDayLabel } from './text'
import { useLive } from './useLive'
import './dailyReports.css'

interface Draft {
  day: DailyReportDay
  triggerId: string
  candidates: DailyReportTaskRef[]
}

function ReminderSchedule() {
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    function dismiss(event: Event) {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [])

  return <details className="daily-report-schedule" ref={menu} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return
    event.preventDefault()
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary')?.focus()
  }}>
    <summary aria-label="Напоминания"><ReportIcon name="clock" /><span>Напоминания</span></summary>
    <p>За 30 минут до конца рабочего дня по графику. Без графика — по будням в 17:30 по Москве.</p>
  </details>
}

export function DailyReportsChat({ me, onBack }: { me: UserDto; onBack: () => void }) {
  const { openTask, reload } = useAppActions()
  const [data, setData] = useState<DailyReportsResponse | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [saveError, setSaveError] = useState<unknown>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const editing = useRef<Draft | null>(null)
  editing.current = draft
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const active = useRef(false)
  const request = useRef<AbortController | null>(null)
  const candidateRequest = useRef<AbortController | null>(null)
  const history = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<string | null>(null)

  const load = useCallback(async () => {
    if (request.current || saving.current) return
    const controller = new AbortController()
    request.current = controller
    try {
      const current = editing.current
      const next = await dailyReportsApi.list(controller.signal)
      const choices = !current || controller.signal.aborted ? null : next.days[0]?.date === current.day.date
        ? next.candidateTasks : await dailyReportsApi.candidates(current.day.date, controller.signal)
      if (!controller.signal.aborted) {
        if (current && choices) {
          const fresh = next.days.find(day => day.date === current.day.date)
          setDraft(open => {
            if (open !== current) return open
            // Deleted report entries are redacted without a version bump. Never keep a copy
            // in the editor. An unrelated refresh must preserve the employee's unsent work.
            if (!fresh || current.day.report?.workedTasks.some(task => !fresh.report?.workedTasks.some(t => t.id === task.id))
              || current.day.report?.ownItems.some(item => !fresh.report?.ownItems.some(i => i.id === item.id))) return null
            return { ...current, candidates: choices }
          })
        }
        setData(next)
        setLoadError(null)
      }
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(error)
    } finally {
      if (request.current === controller) request.current = null
    }
  }, [])

  useEffect(() => {
    active.current = true
    const refreshVisible = () => { if (document.visibilityState === 'visible') void load() }
    // Both the live event and the worker's cache purge invalidate reads. Revalidate once
    // the burst settles, including after a reconnect or a removal in another tab.
    let timer: number | undefined
    const unsubscribe = onContentChange(() => {
      candidateRequest.current?.abort()
      request.current?.abort()
      request.current = null
      setData(null)
      window.clearTimeout(timer)
      timer = window.setTimeout(refreshVisible, 180)
    })
    void load()
    const interval = window.setInterval(refreshVisible, 60_000)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      active.current = false
      unsubscribe()
      window.clearTimeout(timer)
      candidateRequest.current?.abort()
      request.current?.abort()
      request.current = null
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [load])
  useLive(event => { if (event.type === 'daily.reports.changed') void load() })

  const days = data?.days.filter(day => day.reminder || day.report) ?? []
  const latest = days[0]
  const newestMessage = latest?.report?.messageId ?? latest?.reminder?.id
  useLayoutEffect(() => {
    if (history.current && !editing.current) history.current.scrollTop = history.current.scrollHeight
  }, [newestMessage])

  // Opening the form reduces the log height, especially on phones. Keep the chosen day in view.
  const draftDate = data && draft?.day.date
  useLayoutEffect(() => {
    if (!draftDate) return
    document.getElementById(`daily-report-day-${draftDate}`)?.lastElementChild?.scrollIntoView({ block: 'nearest' })
  }, [draftDate])
  useLayoutEffect(() => {
    if (!draft && returnFocus.current) {
      document.getElementById(returnFocus.current)?.focus({ preventScroll: true })
      returnFocus.current = null
    }
  }, [draft])

  async function start(day: DailyReportDay, triggerId: string) {
    candidateRequest.current?.abort()
    const controller = new AbortController()
    candidateRequest.current = controller
    setSaveError(null)
    try {
      // Older reports have their own date-specific choices.
      const candidates = await dailyReportsApi.candidates(day.date, controller.signal)
      if (!controller.signal.aborted) setDraft({ day, triggerId, candidates })
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(error)
    }
  }

  function cancel() {
    if (draft) returnFocus.current = draft.triggerId
    setDraft(null)
    setSaveError(null)
  }

  async function save(input: SaveDailyReportInput) {
    if (!draft || saving.current) return
    const { date } = draft.day
    saving.current = true
    request.current?.abort()
    request.current = null
    setBusy(true)
    setSaveError(null)
    try {
      const saved = await dailyReportsApi.save(date, input)
      // The report creates tasks through the normal workflow. Refresh their workspace projections
      // as well, including on mobile before the employee switches back to their tasks.
      void reload().catch(() => undefined)
      if (!active.current) return
      setData(current => current && { ...current, days: current.days.map(day => day.date === saved.date ? saved : day) })
      returnFocus.current = `daily-report-edit-${date}`
      setDraft(null)
    } catch (error) {
      if (active.current) setSaveError(error)
    } finally {
      saving.current = false
      if (active.current) {
        setBusy(false)
        void load()
      }
    }
  }

  function messageAction(day: DailyReportDay) {
    return <div className="chat-msg-actions">
      <button type="button" className="chat-action" disabled={draft !== null}
        id={`daily-report-${day.report ? 'edit' : 'reply'}-${day.date}`}
        onClick={event => void start(day, event.currentTarget.id)}>
        {day.report ? 'Изменить' : 'Ответить'}
      </button>
    </div>
  }

  const now = new Date()
  const sent = Boolean(latest?.report)
  return <section className="chat-page chats-view report-view" aria-labelledby="daily-report-title">
    <header className="chats-head">
      <button type="button" className="chats-back" onClick={onBack} aria-label="Ко всем чатам">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
      <div className="chats-head-main">
        <h1 className="chats-title" id="daily-report-title"><ReportAvatar /><span>{DAILY_REPORTS_TITLE}</span></h1>
      </div>
      <ReminderSchedule />
    </header>
    <div className="chat">
      {loadError != null && <div className="daily-report-load-error">
        <ErrorNote error={loadError} />
        <button type="button" className="link-button" onClick={() => void load()}>Повторить загрузку</button>
      </div>}
      <div className="chat-list" role="log" aria-label="История переписки" tabIndex={0} ref={history}>
        {!data && loadError == null && <p className="chat-empty">Загружаем историю…</p>}
        {data && days.length === 0 && <p className="chat-empty">Отчётов пока нет. Ответить можно, когда придёт напоминание.</p>}
        {[...days].reverse().map(day => <div key={day.date} id={`daily-report-day-${day.date}`} className="chat-row">
          <div className="chat-day">
            <span><time dateTime={day.date} title={reportDate(day.date)}>{formatDayLabel(day.date, now)}</time></span>
          </div>
          {day.reminder && <article className="chat-msg">
            <ReportAvatar />
            <div className="chat-msg-main">
              <header className="chat-msg-head">
                <span className="chat-msg-name">Task manager</span>
                <time className="chat-msg-time" dateTime={day.reminder.sentAt}>{reportTime(day.reminder.sentAt)}</time>
              </header>
              <p className="chat-msg-body">{day.reminder.shiftEndsAt && day.reminder.sentAt < day.reminder.shiftEndsAt
                ? `Рабочий день заканчивается в ${reportTime(day.reminder.shiftEndsAt)}. ` : 'Пора подвести итог дня. '}
                Отметьте задачи, над которыми работали, и добавьте другие дела, если нужно.</p>
            </div>
            {!day.report && day !== latest && messageAction(day)}
          </article>}
          {day.report && <article className="chat-msg is-mine">
            <AvatarImage user={me} className="chat-avatar" />
            <div className="chat-msg-main">
              <header className="chat-msg-head">
                <span className="chat-msg-name">Вы</span>
                <time className="chat-msg-time" dateTime={day.report.updatedAt}>{reportTime(day.report.updatedAt)}</time>
                {day.report.version > 1 && <span className="chat-edited">изменено</span>}
              </header>
              <p className="chat-msg-body">Отчёт за {reportDate(day.date)}</p>
              <DailyReportContent report={day.report} onOpenOwnTask={openTask} />
            </div>
            {messageAction(day)}
          </article>}
        </div>)}
      </div>
      {(draft || latest) && <div className={`chat-composer${draft ? ' editing' : ''}`} hidden={!data}>
        {draft ? <DailyReportEditor key={draft.day.date} day={draft.day} candidates={draft.candidates}
          busy={busy} error={saveError} conflict={saveError instanceof ApiRequestError && saveError.body.details === 'daily_report_version'}
          onCancel={cancel} onReload={() => { cancel(); void load() }} onSave={input => void save(input)} />
          : latest && <>
            <button type="button" className="chat-composer-row daily-report-reply" id="daily-report-latest"
              onClick={event => void start(latest, event.currentTarget.id)}>
              <span className="chat-attach"><ReportIcon name={sent ? 'check' : 'reply'} size={20} /></span>
              <span className="chat-input">{sent ? 'Изменить отчёт' : 'Ответить на напоминание'}</span>
              <span className="chat-send"><ReportIcon name={sent ? 'edit' : 'next'} /></span>
            </button>
            <p className="chat-hint" role="status">{sent ? 'Отчёт отправлен и сохранён в истории чата' : 'Выберите задачи или добавьте своё дело'}</p>
          </>}
      </div>}
    </div>
  </section>
}
