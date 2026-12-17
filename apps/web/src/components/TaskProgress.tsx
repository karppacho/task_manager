import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { isOtherYear, UpdateTaskProgressInput, type Task, type TaskProgressResponse } from '@task-manager/shared/model'
import { ApiRequestError, request } from '../api/http'
import { findUser, fullName, type Lookup } from '../workspace'
import { ErrorNote, useAction } from './ui'
import './task-progress.css'

const dayFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })
const dayWithYearFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
let readVersion = 0

function formatProgressDay(day: string, today: string): string {
  const format = isOtherYear(day, today) ? dayWithYearFormat : dayFormat
  return format.format(new Date(day + 'T00:00:00Z'))
}

export function TaskProgress({ task, lookup }: { task: Task; lookup: Lookup }) {
  const headingId = useId()
  const historyId = useId()
  const noteId = useId()
  const validationId = useId()
  const [progress, setProgress] = useState<TaskProgressResponse | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [retry, setRetry] = useState(0)
  const [draft, setDraft] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const currentRead = useRef<AbortController | null>(null)
  const action = useAction()
  const path = '/tasks/' + encodeURIComponent(task.id) + '/progress'

  // Refresh when task details change (including status or permissions). A read initiated before
  // a write must not overwrite its response. A fresh read also reconciles an unsuccessful write.
  useEffect(() => {
    if (action.busy) return
    const controller = new AbortController()
    currentRead.current = controller
    setLoadError(null)
    void request<TaskProgressResponse>('GET', path, undefined, { signal: controller.signal, readVersion: ++readVersion }).then(
      (next) => {
        if (!controller.signal.aborted) setProgress(next)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setProgress(null)
        if (!(error instanceof ApiRequestError && error.status === 404)) setLoadError(error)
      },
    )
    return () => {
      controller.abort()
      currentRead.current = null
    }
  }, [path, task, retry, action.busy])

  if (!progress) {
    return loadError ? (
      <section className="panel-section task-progress" aria-labelledby={headingId}>
        <h3 id={headingId} className="mono-label">Прогресс задачи</h3>
        <ErrorNote error={loadError} />
        <button type="button" className="link-button task-progress-retry" onClick={() => setRetry((n) => n + 1)}>Повторить загрузку</button>
      </section>
    ) : null
  }

  const latest = progress.history[0]
  if (!progress.enabled && !progress.canSetMode && !latest) return null

  const value = draft ?? (latest ? String(latest.percent) : '')
  const lastDay = latest ? formatProgressDay(latest.date, progress.today) : null
  const note = latest?.date === progress.today
    ? 'Сегодня, ' + lastDay + ' · Сохранено'
    : (lastDay ? 'Последняя отметка ' + lastDay + '.' : 'Отметок пока нет.') +
      (progress.canRecord ? ' Укажите прогресс за сегодня.' : '')

  function update(input: UpdateTaskProgressInput) {
    if (action.busy) return
    currentRead.current?.abort()
    void action.run(async () => {
      const next = await request<TaskProgressResponse>('PUT', path, input)
      setProgress(next)
      setDraft(null)
      setInvalid(false)
      if (!next.enabled) setExpanded(false)
    })
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!progress?.canRecord || action.busy) return
    const result = UpdateTaskProgressInput.safeParse({ percent: /^[0-9]{1,3}$/.test(value) ? Number(value) : NaN })
    setInvalid(!result.success)
    if (result.success) update(result.data)
  }

  return (
    <section className="panel-section task-progress" aria-labelledby={headingId}>
      <div className="task-progress-head">
        <h3 id={headingId} className="mono-label">Прогресс задачи</h3>
        {progress.enabled && <strong>{latest ? latest.percent + '%' : '—'}</strong>}
        {!progress.enabled && progress.canSetMode && (
          <button type="button" className="link-button" disabled={action.busy} onClick={() => update({ enabled: true })}>
            Включить поэтапный режим
          </button>
        )}
      </div>
      {(progress.enabled || latest) && (
        <div className="task-progress-content">
          {progress.enabled && (
            <>
              {latest ? (
                <div className="task-progress-track" role="progressbar" aria-labelledby={headingId} aria-valuenow={latest.percent}>
                  <span style={{ width: latest.percent + '%' }} />
                </div>
              ) : <div className="task-progress-track" aria-hidden="true" />}
              <p className="task-progress-note" id={noteId} role="status">{note}</p>
              {progress.canRecord && (
                <form className="task-progress-entry" onSubmit={save} noValidate>
                  <label>
                    <input
                      type="text"
                      aria-label="Процент выполнения"
                      aria-describedby={invalid ? noteId + ' ' + validationId : noteId}
                      aria-invalid={invalid || undefined}
                      inputMode="numeric"
                      maxLength={3}
                      required
                      value={value}
                      disabled={action.busy}
                      onChange={(event) => {
                        setDraft(event.currentTarget.value)
                        setInvalid(false)
                        action.clear()
                      }}
                    />
                    <span aria-hidden="true">%</span>
                  </label>
                  <button type="submit" className="btn btn-primary" disabled={action.busy}>Сохранить</button>
                  {invalid && <p className="task-progress-validation" id={validationId} role="alert">Введите целое число от 0 до 100.</p>}
                </form>
              )}
            </>
          )}
          {(latest || (progress.enabled && progress.canSetMode)) && (
            <div className="task-progress-options">
              {latest && (
                <button type="button" className="link-button" aria-expanded={expanded} aria-controls={historyId} onClick={() => setExpanded(!expanded)}>
                  {expanded ? 'Скрыть историю' : 'История по дням'}
                </button>
              )}
              {progress.enabled && progress.canSetMode && (
                <button type="button" className="link-button task-progress-off" disabled={action.busy} onClick={() => update({ enabled: false })}>
                  Выключить режим
                </button>
              )}
            </div>
          )}
          {latest && (
            <ul id={historyId} className="task-progress-history" hidden={!expanded}>
              {progress.history.map((entry) => (
                <li key={entry.date} className="task-progress-day">
                  <span>
                    <time dateTime={entry.date}>{formatProgressDay(entry.date, progress.today)}</time>
                    {entry.recordedBy && ' · ' + fullName(findUser(lookup, entry.recordedBy))}
                  </span>
                  <strong>{entry.percent}%</strong>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <ErrorNote error={action.error} />
    </section>
  )
}
