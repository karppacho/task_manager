import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { canCreateTaskReminder, TASK_REMINDER_COMMENT_MAX, type Task, type TaskReminderDto, type TaskReminderForTask, type UserDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import { useLive } from '../chat'
import { TaskCardDialog } from '../components/TaskCardDialog'
import { ErrorNote } from '../components/ui'
import { contentGeneration, taskWasRemoved, useContentGeneration } from '../personalData'
import { reminderApi } from './api'
import { formatReminder, reminderFields, reminderInstant } from './dates'
import './reminders.css'

/** Its state lives only in this authenticated task view; no draft, workspace or shared task history contains the note. */
export function PersonalTaskReminder({ task, viewer }: { task: Task; viewer: UserDto }) {
  const content = useContentGeneration()
  const [snapshot, setSnapshot] = useState<TaskReminderForTask | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [message, setMessage] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const alive = useRef(false)
  const requests = useRef(0)
  const scope = `${viewer.id}:${task.id}:${content}`
  const latestScope = useRef(scope)
  latestScope.current = scope
  const current = useCallback(() => alive.current && latestScope.current === scope && contentGeneration() === content && !taskWasRemoved(task.id), [scope, content, task.id])
  const load = useCallback(async () => {
    const sequence = ++requests.current
    try {
      const next = await reminderApi.forTask(task.id)
      if (!current() || sequence !== requests.current) return
      setSnapshot(next); setError(null)
    } catch (reason) {
      if (!current() || sequence !== requests.current) return
      if (reason instanceof ApiRequestError && (reason.status === 403 || reason.status === 404)) { setSnapshot({ reminder: null, canCreate: false }); setEditing(false) }
      else setError(reason)
    }
  }, [task.id, current])
  useEffect(() => {
    alive.current = true; setSnapshot(null); setError(null); setMessage(''); setEditing(false)
    void load()
    return () => { alive.current = false; requests.current++ }
  }, [load])
  useLive(event => {
    if (event.type === 'task.reminders.changed' || event.type === 'tasks.resync' || event.type === 'task.changed' && event.taskId === task.id) void load()
  }, { onReconnect: () => void load() })

  async function cancel() {
    if (busy || !snapshot?.reminder || !current()) return
    setBusy(true); setError(null); setMessage('')
    try {
      await reminderApi.cancel(snapshot.reminder)
      if (!current()) return
      requests.current++; setSnapshot({ reminder: null, canCreate: true }); setMessage('Напоминание отменено.')
    } catch (reason) { if (current()) { setError(reason); void load() } }
    finally { if (current()) setBusy(false) }
  }

  if (!canCreateTaskReminder(viewer, task) || snapshot?.canCreate === false || latestScope.current !== scope) return null
  const reminder = snapshot?.reminder ?? null
  return <section className="panel-section reminder-section" aria-label="Моё напоминание">
    <div className="reminder-heading"><svg className="reminder-icon" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round"/></svg><h2 className="mono-label">Моё напоминание</h2><span className="reminder-private">Только вам</span></div>
    {!snapshot ? <p className="muted">{error ? 'Не удалось загрузить напоминание.' : 'Загрузка…'}</p> : reminder ? <div>
      <p className="reminder-at">{formatReminder(reminder.remindAt)}</p>
      {reminder.comment && <p className="reminder-comment">{reminder.comment}</p>}
      <div className="reminder-actions"><button type="button" className="link-button" disabled={busy} onClick={() => { setError(null); setMessage(''); setEditing(true) }}>Изменить</button><button type="button" className="link-button reminder-cancel" disabled={busy} onClick={() => void cancel()}>{busy ? 'Отменяем…' : 'Отменить напоминание'}</button></div>
    </div> : <div className="reminder-empty"><p>Выберите, когда напомнить вам об этой задаче.</p><button type="button" className="chip" onClick={() => { setError(null); setMessage(''); setEditing(true) }}>Напомнить себе</button></div>}
    <ErrorNote error={error}/>
    {error != null && !snapshot && <button type="button" className="link-button" onClick={() => void load()}>Повторить загрузку</button>}
    {message && <p className="reminder-message" role="status">{message}</p>}
    {editing && <ReminderEditor key={scope} task={task} reminder={reminder} current={current} onClose={() => setEditing(false)} onSaved={saved => {
      if (!current()) return
      requests.current++; setSnapshot({ reminder: saved, canCreate: true }); setEditing(false); setMessage('Напоминание сохранено.')
    }}/>}
  </section>
}

function ReminderEditor({ task, reminder: openingReminder, current, onClose, onSaved }: { task: Task; reminder: TaskReminderDto | null; current: () => boolean; onClose: () => void; onSaved: (reminder: TaskReminderDto) => void }) {
  // A live refresh must not silently authorize overwriting a newer reminder with this older draft.
  const [reminder] = useState(openingReminder)
  const initial = reminderFields(reminder?.remindAt)
  const [date, setDate] = useState(initial.date)
  const [time, setTime] = useState(initial.time)
  const [comment, setComment] = useState(reminder?.comment ?? '')
  const [validation, setValidation] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (working.current || !current()) return
    const parsed = reminderInstant(date, time)
    if (!parsed.at) { setValidation(parsed.error!); return }
    working.current = true; setBusy(true); setValidation(''); setError(null)
    try {
      const input = { remindAt: parsed.at, comment: comment.trim() || null }
      const saved = reminder ? await reminderApi.update(reminder.id, { ...input, expectedUpdatedAt: reminder.updatedAt }) : await reminderApi.create(task.id, input)
      if (alive.current && current()) onSaved(saved)
    } catch (reason) { if (alive.current && current()) setError(reason) }
    finally { working.current = false; if (alive.current && current()) setBusy(false) }
  }
  return <TaskCardDialog title={reminder ? 'Изменить напоминание' : 'Напомнить себе'} onClose={onClose} closeDisabled={busy}>
    <div className="reminder-editor"><p className="reminder-task-title">{task.title}</p><form className="form" onSubmit={event => void submit(event)} noValidate>
      <div className="field-row"><label className="field"><span className="field-label">Дата</span><input className="input" type="date" value={date} disabled={busy} required onChange={event => { setDate(event.target.value); setValidation('') }}/></label><label className="field"><span className="field-label">Время</span><input className="input" type="time" step="60" value={time} disabled={busy} required onChange={event => { setTime(event.target.value); setValidation('') }}/></label></div>
      <p className="reminder-timezone">Время московское · МСК</p>
      <label className="field"><span className="field-label">Комментарий <span className="reminder-optional">· необязательно</span></span><textarea className="input textarea" value={comment} disabled={busy} onChange={event => setComment(event.target.value)} rows={3} maxLength={TASK_REMINDER_COMMENT_MAX} placeholder="Например, сначала уточнить реквизиты"/><span className="field-hint">Комментарий виден только вам и придёт в уведомлении.</span></label>
      {validation && <p className="reminder-error" role="alert">{validation}</p>}<ErrorNote error={error}/>
      <div className="form-actions"><button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>Отмена</button><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Сохраняем…' : reminder ? 'Сохранить изменения' : 'Сохранить'}</button></div>
    </form></div>
  </TaskCardDialog>
}
