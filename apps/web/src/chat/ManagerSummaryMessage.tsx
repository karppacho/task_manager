import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ManagerSummaryPayload, ManagerSummaryTask } from '@task-manager/shared/model'
import { formatMonth, formatRange } from '../components/ratingFormat'
import { moscowDay } from '../dates'
import { closeTopLayer, useLayer } from '../nav'
import { useOverlayRoot } from '../nav/overlayRoots'
import { formatTime } from './text'
import './managerSummary.css'

const dateFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit' })
const shortDate = (at: string) => dateFormat.format(new Date(at))
const dateTime = (at: string) => `${shortDate(at)} ${formatTime(at)}`
const names = (task: ManagerSummaryTask) => task.assignees.map(person => person.name).join(', ')

function groupCompleted(tasks: ManagerSummaryTask[]) {
  const unique = new Map(tasks.map(task => [task.taskId, task]))
  const people = new Map<string, { id: string; name: string; count: number }>()
  const groups = new Map<string, { key: string; title: string; personal: boolean; tasks: ManagerSummaryTask[] }>()
  for (const task of unique.values()) {
    const assignees = [...new Map(task.assignees.map(person => [person.id, person])).values()]
    for (const person of assignees) {
      const current = people.get(person.id)
      if (current) current.count++
      else people.set(person.id, { ...person, count: 1 })
    }
    const key = task.personal ? 'personal' : JSON.stringify(assignees.map(person => person.id).sort())
    const group = groups.get(key) ?? {
      key, personal: task.personal, title: task.personal ? 'Поставил лично' : names(task), tasks: [],
    }
    group.tasks.push(task)
    groups.set(key, group)
  }
  return {
    count: unique.size,
    people: [...people.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    groups: [...groups.values()].sort((a, b) => Number(b.personal) - Number(a.personal) || a.title.localeCompare(b.title, 'ru')),
  }
}

function TaskSummaryDialog({ task, onClose }: { task: ManagerSummaryTask; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayer(true, onClose)
  useOverlayRoot(dialog)
  useEffect(() => {
    const element = dialog.current
    const opener = document.activeElement
    element?.showModal()
    return () => {
      element?.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog ref={dialog} className="summary-task-dialog" aria-label={task.title}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); closeTopLayer() }}>
      <p className="summary-dialog-caption">Завершённая задача</p>
      <h2>{task.title}</h2>
      <p className="summary-dialog-person">{task.assignees.length === 1 ? 'Исполнитель' : 'Исполнители'} — {names(task)}</p>
      <p className="summary-dialog-person">Постановщик — {task.authorName}</p>
      {task.result && <p className="summary-dialog-result">{task.result}</p>}
      {task.events.length > 0 && <>
        <h3>Движения за период</h3>
        <ul>{task.events.map((event, index) => <li key={index}>
          <time dateTime={event.at}>{dateTime(event.at)}</time>{event.text}
        </li>)}</ul>
      </>}
      <button type="button" className="summary-dialog-close" autoFocus onClick={onClose}>Закрыть</button>
    </dialog>
  )
}

export const ManagerSummaryMessage = memo(function ManagerSummaryMessage({ summary }: { summary: ManagerSummaryPayload }) {
  const [selected, setSelected] = useState<ManagerSummaryTask | null>(null)
  const { count, people, groups } = useMemo(() => groupCompleted(summary.tasks), [summary.tasks])
  const weekly = summary.period === 'week'
  const period = weekly ? `${formatRange(summary.from, summary.to, summary.to)} ${summary.to.slice(0, 4)}` : formatMonth(summary.from)
  return (
    <article className="manager-summary" aria-label={weekly ? 'Недельная сводка' : 'Месячная сводка'}>
      <header>
        <h2>{weekly ? 'Недельная сводка' : 'Месячная сводка'}</h2>
        <time dateTime={summary.scheduledAt}>{formatTime(summary.scheduledAt)}</time>
      </header>
      <p className="summary-period">{period}</p>
      <div className="summary-completed">
        {count === 0 ? <p className="summary-total">За этот период завершённых задач нет.</p> : <>
          <h3 className="summary-total">Завершено за период — {count}</h3>
          <ul className="summary-people" aria-label="Завершено по исполнителям">
            {people.map(person => <li key={person.id}>{person.name} — {person.count}</li>)}
          </ul>
          {groups.map(group => <section className="summary-group" key={group.key}>
            <h4>{group.title}</h4>
            <ul>{group.tasks.map(task => <li key={task.taskId}>
              <button type="button" className="summary-task-link" aria-haspopup="dialog" onClick={() => setSelected(task)}>{task.title}</button>
              <p className="summary-task-meta">
                Завершено <time dateTime={task.completedAt}>{dateTime(task.completedAt)}</time>
                {task.personal && ` · ${names(task)}`}
                {weekly && moscowDay(task.completedAt) < summary.from && ' · После прошлой сводки'}
              </p>
              {task.result && <p className="summary-task-result">{task.result}</p>}
              {task.events.length > 1 && <p className="summary-task-history">
                {task.events.map(event => `${shortDate(event.at)} — ${event.text}`).join(' → ')}
              </p>}
            </li>)}</ul>
          </section>)}
        </>}
      </div>
      {selected && <TaskSummaryDialog task={selected} onClose={() => setSelected(null)} />}
    </article>
  )
})
