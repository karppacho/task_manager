import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { DailyReportDay, DailyReportTaskRef, SaveDailyReportInput } from '@task-manager/shared/model'
import { ErrorNote } from '../components/ui'
import { ReportIcon, reportDate, reportTime } from './DailyReportContent'

type OwnItem = SaveDailyReportInput['ownItems'][number]
const MAX_OWN_ITEMS = 25
const MAX_WORKED_TASKS = 500
const moscowDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date())
const emptyItem: Omit<OwnItem, 'id'> = { title: '', dueDate: '', status: 'active' }

export function DailyReportEditor({ day, candidates, busy, error, conflict, onCancel, onReload, onSave }: {
  day: DailyReportDay
  candidates: DailyReportTaskRef[]
  busy: boolean
  error: unknown
  conflict: boolean
  onCancel: () => void
  onReload: () => void
  onSave: (input: SaveDailyReportInput) => void
}) {
  const [workedIds, setWorkedIds] = useState(() => new Set(day.report?.workedTasks.map(task => task.id)))
  const [items, setItems] = useState<OwnItem[]>(() =>
    (day.report?.ownItems ?? []).map(({ id, title, dueDate, status }) => ({ id, title, dueDate, status })))
  const [newItem, setNewItem] = useState(emptyItem)
  const form = useRef<HTMLFormElement>(null)
  const titleField = useRef<HTMLInputElement>(null)
  const dueField = useRef<HTMLInputElement>(null)
  const editing = day.report !== null
  const tasks = [...new Map([...(day.report?.workedTasks ?? []), ...candidates].map(task => [task.id, task])).values()]
  useLayoutEffect(() => {
    const available = new Set([...candidates, ...(day.report?.workedTasks ?? [])].map(task => task.id))
    setWorkedIds(current => {
      const kept = [...current].filter(id => available.has(id))
      return kept.length === current.size ? current : new Set(kept)
    })
  }, [candidates, day.report])
  const newTitle = newItem.title.trim()
  const hasContent = Boolean(workedIds.size || items.length || newTitle)

  useLayoutEffect(() => {
    const firstInput = form.current?.querySelector<HTMLInputElement>('input:not([disabled])')
    firstInput?.focus()
  }, [])

  function withNewItem() {
    if (!newTitle) return items
    if (items.length >= MAX_OWN_ITEMS || !dueField.current?.reportValidity()) return null
    return [...items, { ...newItem, title: newTitle, id: crypto.randomUUID() }]
  }

  function addItem() {
    const next = withNewItem()
    if (!next || next === items) return
    setItems(next)
    setNewItem(emptyItem)
    titleField.current?.focus()
  }

  function updateItem(id: string, patch: Partial<Omit<OwnItem, 'id'>>) {
    setItems(current => current.map(item => item.id === id ? { ...item, ...patch } : item))
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || conflict || !hasContent) return
    const next = withNewItem()
    if (!next) return
    // Keep the new UUID on retries, even when the previous response was lost.
    setItems(next)
    setNewItem(emptyItem)
    onSave({ expectedVersion: day.report?.version ?? 0, workedTaskIds: [...workedIds], ownItems: next })
  }

  return <form className="daily-report-editor" ref={form} onSubmit={submit}>
    <div className="daily-report-reply-head">
      <div className="daily-report-quote">
        <strong>{editing ? 'Редактирование отчёта' : 'Ответ на напоминание'}</strong>
        <span>{reportDate(day.date)}{day.reminder && ` · Task manager · ${reportTime(day.reminder.sentAt)}`}</span>
      </div>
      <button type="button" className="daily-report-icon-button" aria-label="Отменить" disabled={busy} onClick={onCancel}>
        <ReportIcon name="close" />
      </button>
    </div>
    <fieldset className="daily-report-editor-fields" disabled={busy || conflict} aria-label="Содержание отчёта">
      <fieldset className="daily-report-checklist">
        <legend>Мои задачи</legend>
        {tasks.map(task => <label className="daily-report-checkbox" key={task.id}>
          <input type="checkbox" checked={workedIds.has(task.id)} disabled={!workedIds.has(task.id) && workedIds.size >= MAX_WORKED_TASKS}
            onChange={event => {
              const next = new Set(workedIds)
              if (event.target.checked) next.add(task.id)
              else next.delete(task.id)
              setWorkedIds(next)
            }} />
          <span>{task.title}</span>
        </label>)}
        <p className="daily-report-help">{tasks.length
          ? 'Отметки попадут в историю и не изменят эффективность.'
          : 'Нет задач для отметки. Можно добавить своё дело.'}</p>
      </fieldset>
      <fieldset className="daily-report-checklist">
        <legend>Свои дела</legend>
        {items.map(item => {
          const saved = day.report?.ownItems.find(saved => saved.id === item.id)
          const completed = saved?.status === 'completed'
          return <div key={item.id} className="daily-report-own-item">
            {completed ? <span>{item.title}<small>Срок: {reportDate(item.dueDate)}</small></span>
              : <details className="daily-report-item-details">
                <summary aria-label={`Изменить дело: ${item.title}`}>{item.title || 'Название дела'}{item.dueDate && <small>Срок: {reportDate(item.dueDate)}</small>}</summary>
                <label className="field">
                  <span className="field-label">Название дела</span>
                  <input className="input" required maxLength={200} value={item.title}
                    onChange={event => updateItem(item.id, { title: event.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">Срок задачи</span>
                  <input className="input" type="date" required min={saved?.dueDate === item.dueDate ? undefined : moscowDate()} max="9999-12-31"
                    value={item.dueDate} onChange={event => updateItem(item.id, { dueDate: event.target.value })} />
                </label>
              </details>}
            <StatusSelect value={item.status} label={`Статус: ${item.title}`} disabled={completed}
              onChange={status => updateItem(item.id, { status })} />
            <button type="button" className="daily-report-icon-button" aria-label={`Убрать из отчёта: ${item.title}`}
              onClick={() => setItems(current => current.filter(value => value.id !== item.id))}>
              <ReportIcon name="close" size={16} />
            </button>
          </div>
        })}
        {items.length < MAX_OWN_ITEMS && <div className="daily-report-add-row">
          <label className="field">
            <span className="field-label">Название дела</span>
            <input ref={titleField} className="input" placeholder="Например, сверить заявки" maxLength={200} value={newItem.title}
              onChange={event => setNewItem({ ...newItem, title: event.target.value })} />
          </label>
          <StatusSelect value={newItem.status} label="Статус нового дела" onChange={status => setNewItem({ ...newItem, status })} />
          <label className="field">
            <span className="field-label">Срок задачи</span>
            <input ref={dueField} className="input" type="date" min={moscowDate()} max="9999-12-31" required={Boolean(newTitle)}
              value={newItem.dueDate} onChange={event => setNewItem({ ...newItem, dueDate: event.target.value })} />
          </label>
          <button type="button" className="daily-report-icon-button" aria-label="Добавить своё дело" disabled={!newTitle} onClick={addItem}>
            <ReportIcon name="plus" />
          </button>
        </div>}
        <p className="daily-report-help">Завершённое своё дело — +2 к рейтингу, как задача самому себе.</p>
        {editing && <p className="daily-report-help">Если убрать своё дело из отчёта, связанная задача останется в списке задач.</p>}
      </fieldset>
    </fieldset>
    {conflict ? <p className="daily-report-help" role="alert">
      Отчёт уже изменился. <button className="link-button" type="button" onClick={onReload}>Отменить правки и загрузить сохранённую версию</button>
    </p> : <ErrorNote error={error} />}
    <div className="chat-composer-row daily-report-send-row">
      <button className="daily-report-submit" type="submit" disabled={!hasContent || conflict || busy}>
        {busy ? 'Сохраняем…' : editing ? 'Сохранить изменения' : 'Отправить отчёт'}
        <span className="chat-send"><ReportIcon name={editing ? 'check' : 'send'} /></span>
      </button>
    </div>
  </form>
}

function StatusSelect({ value, label, disabled, onChange }: {
  value: OwnItem['status']
  label: string
  disabled?: boolean
  onChange: (status: OwnItem['status']) => void
}) {
  return <label className="field">
    <span className="field-label">Статус</span>
    <select className="input" aria-label={label} value={value} disabled={disabled}
      onChange={event => onChange(event.target.value === 'completed' ? 'completed' : 'active')}>
      <option value="active">Ещё работаю</option>
      <option value="completed">Завершил</option>
    </select>
  </label>
}
