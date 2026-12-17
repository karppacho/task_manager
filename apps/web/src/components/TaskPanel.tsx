import { useEffect, useRef, useState } from 'react'
import {
  allowedActions,
  canCloseWithSubtasks,
  checkHotLimit,
  checkTransition,
  openSubtasks,
  type AllowedActions,
  type Task,
  type UserDto,
} from '@task-manager/shared/model'
import { DEMO } from '../api'
import { festivalTasks } from '../api/demoFestival'
import { ChatPanel } from '../chat/ChatPanel'
import { HelpButton } from '../help/HelpButton'
import { closeTopLayer } from '../nav'
import { useOverlayRoot } from '../nav/overlayRoots'
import { canViewerSee, visibilityContext, type Lookup, type TaskView } from '../workspace'
import { TaskSummary } from './InlineFields'
import { LiveTask } from './LiveTask'
import { RemoveTask } from './RemoveTask'
import { CompleteWithSubtasks, SubtaskList, SubtasksBlock } from './TaskParts'
import './task-card.css'

interface Props {
  view: TaskView
  viewer: UserDto
  lookup: Lookup
  onClose: () => void
  /** Switch the panel to another task: a subtask, the parent, a conflicting hot task. */
  onOpenTask: (id: string) => void
  /** Reload the workspace after a change (real mode). */
  onChanged: () => Promise<void>
  /** Opened by a link to the task's files (`&attach=1`): the files block is scrolled to and pointed at. */
  focusFiles?: boolean
  focusDiscussion?: boolean
  backLabel?: string
  /** A direct entry from a source queue returns there, even when this task has a parent. */
  preferSourceBack?: boolean
  onBack?: () => void
  onOpenParent?: (id: string) => void
  navigationPlaces?: Map<string, { scroll: number; focusTaskId?: string }>
}

export function TaskPanel(props: Props) {
  return <FullTaskPanel {...props} />
}

function FullTaskPanel({ view, viewer, lookup, onClose, onOpenTask, onChanged, focusFiles, focusDiscussion, backLabel = 'К списку задач', preferSourceBack = false, onBack = onClose, onOpenParent = onOpenTask, navigationPlaces }: Props) {
  const [removing, setRemoving] = useState(false)
  const [parent, setParent] = useState<Task | null>(null)
  const heading = useRef<HTMLButtonElement>(null)
  const page = useRef<HTMLElement>(null)
  useOverlayRoot(page)
  const { task } = view
  const subtasks = (lookup.subtasksByParent.get(task.id) ?? []).filter(s => !DEMO || canViewerSee(viewer, s, lookup))
  const navigateTask = (id: string) => {
    navigationPlaces?.set(task.id, { scroll: window.scrollY, focusTaskId: page.current?.querySelector(`[data-task-id="${CSS.escape(id)}"]`) ? id : undefined })
    onOpenTask(id)
  }
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const title = previous?.closest('.task-title-line')?.querySelector<HTMLElement>('.task-open')
    const scroll = window.scrollY
    window.scrollTo(0, 0)
    heading.current?.focus({ preventScroll: true })
    const remembered = navigationPlaces?.get(task.id)
    const restore = () => {
      if (!remembered || !page.current?.querySelector('.chat')) return
      window.scrollTo(0, remembered.scroll)
      if (remembered.focusTaskId) page.current.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(remembered.focusTaskId)}"]`)?.focus({ preventScroll: true })
      observer.disconnect()
    }
    const observer = new MutationObserver(restore)
    if (remembered && page.current) { observer.observe(page.current, { childList: true, subtree: true }); restore() }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      event.preventDefault()
      closeTopLayer()
    }
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('keydown', escape)
      observer.disconnect()
      window.scrollTo(0, scroll)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
      else title?.focus({ preventScroll: true })
    }
  }, [])
  const removeButton = !DEMO && (task.viewerActions?.remove ?? task.authorId === viewer.id)
    ? <button type="button" className="btn btn-danger task-card-delete" onClick={() => setRemoving(true)}>Удалить</button>
    : undefined
  return (
    <section ref={page} className="task-card-page" aria-labelledby="panel-title">
      <nav className="task-card-nav" aria-label="Навигация карточки" data-help="task.head">
        <button ref={heading} type="button" className="task-card-back" onClick={parent && !preferSourceBack ? () => onOpenParent(parent.id) : onBack}>← {parent && !preferSourceBack ? 'К основной задаче' : backLabel}</button>
        <div className="task-card-nav-actions">
          <span className="task-card-breadcrumb">Задачи / Карточка</span>
          <HelpButton className="panel-help" topic="task" me={viewer} lookup={lookup} aria-label="Помощь по задаче" data-help="task.help-button" />
          {!DEMO && <details className="task-menu"><summary className="panel-close" aria-label="Действия задачи">⋯</summary><div className="task-menu-items" id="task-card-secondary-actions" /></details>}
          <button type="button" className="panel-close" aria-label="Закрыть карточку" onClick={onBack}>×</button>
        </div>
      </nav>
      {DEMO ? (
        <TaskSummary view={view} viewer={viewer} lookup={lookup} onOpenTask={navigateTask} fullPage>
          <SubtaskList subtasks={subtasks} lookup={lookup} onOpenTask={navigateTask} />
          <DemoDetails task={task} viewer={viewer} lookup={lookup} />
          <DemoActions view={view} viewer={viewer} lookup={lookup} subtasks={subtasks} />
        </TaskSummary>
      ) : <LiveTask view={view} viewer={viewer} lookup={lookup} subtasks={subtasks} onChanged={onChanged} onOpenTask={navigateTask} onOpenParent={onOpenParent} onParentAvailable={setParent} focusFiles={focusFiles} focusDiscussion={focusDiscussion} onUnavailable={onClose} removeButton={removeButton} fullPage />}
      {removeButton && <footer className="task-card-removal">{removeButton}</footer>}
      {removing && <RemoveTask task={task} onClose={() => setRemoving(false)} onRemoved={() => { onClose(); void onChanged() }} />}
    </section>
  )
}

function DemoDetails({ task, viewer, lookup }: { task: Task; viewer: UserDto; lookup: Lookup }) {
  const checklist = festivalTasks.find(item => item.id === task.id)?.checklist
  return <>
    {task.resultComment && <section className="panel-section">
      <h3 className="mono-label">Результат работы</h3>
      <p>{task.resultComment}</p>
    </section>}
    {checklist && <section className="panel-section">
      <h3 className="mono-label">Чек-лист · {task.checklist.done} из {task.checklist.total}</h3>
      <ul className="checklist">
        {checklist.slice(1).map((text, index) => <li className="task-card-check-line" key={text}>
          <input type="checkbox" checked={index < checklist[0]} disabled aria-label={String(text)} />
          <span>{text}</span>
        </li>)}
      </ul>
    </section>}
    {task.commentCount > 0 && <section className="panel-section">
      <h3 className="mono-label task-discussion-heading">Обсуждение</h3>
      <ChatPanel key={task.id} chatKey={task.id} users={[...lookup.users.values()]} me={viewer} inTask readOnly />
    </section>}
  </>
}

const ACTION_LABELS: [keyof AllowedActions, string][] = [
  ['start', 'Взять в работу'],
  ['decline', 'Отказаться'],
  ['complete', 'Завершить'],
  ['cancel', 'Отменить'],
  ['reopen', 'Вернуть в работу'],
  ['edit', 'Изменить'],
  ['changeDue', 'Изменить срок'],
  ['requestDueChange', 'Попросить перенос срока'],
  ['setPriority', 'Сменить приоритет'],
  ['setHot', 'Поставить «Горит»'],
  ['manageCoexecutors', 'Соисполнители'],
  ['addSubtask', 'Добавить подзадачу'],
  ['comment', 'Написать в чат'],
]

/** Demo: what the policy lets the chosen viewer do; shown, not wired. */
function DemoActions({ view, viewer, lookup, subtasks }: { view: TaskView; viewer: UserDto; lookup: Lookup; subtasks: Task[] }) {
  const { task } = view
  // The window of the author or the owner over open subtasks; nothing is saved in the demo.
  const [asking, setAsking] = useState(false)
  const open = openSubtasks(subtasks)
  const allowed = allowedActions(viewer, task, visibilityContext(task, lookup))
  const actions = ACTION_LABELS.filter(([key]) => allowed[key]).map(([key, label]) =>
    key === 'setHot' && view.hot ? ([key, 'Снять «Горит»'] as const) : ([key, label] as const),
  )

  const heldBySubtasks = open.length > 0 && !canCloseWithSubtasks(viewer, task)
  const notes: string[] = []
  const finish = checkTransition(viewer, task, 'done')
  if (allowed.complete && !finish.ok && finish.code === 'document_required') {
    notes.push('Завершить можно только с приложенным документом.')
  }
  if (allowed.setHot && !view.hot && task.status !== 'done') {
    const openHot = [...lookup.tasks.values()]
      .filter((t) => t.responsibleId === task.responsibleId && t.priority === 'hot' && t.status !== 'done')
      .map((t) => t.id)
    if (!checkHotLimit(openHot, task.id).ok) notes.push('У ответственного уже есть горящая задача — вторую поставить нельзя.')
  }

  return (
    <section className="panel-section">
      <h3 className="mono-label">Доступные действия</h3>
      {actions.length > 0 ? (
        <div className="panel-actions">
          {actions.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="chip"
              // «Завершить» over open subtasks shows the window (or the explanation) of the real app.
              disabled={!(key === 'complete' && open.length > 0 && !heldBySubtasks)}
              onClick={() => setAsking(true)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <p className="muted">Только просмотр.</p>
      )}
      {allowed.complete && heldBySubtasks && <SubtasksBlock subtasks={open} lookup={lookup} />}
      {notes.map((note) => (
        <p key={note} className="muted">
          {note}
        </p>
      ))}
      <p className="panel-note">В тестовой версии действия не сохраняются.</p>
      {asking && <CompleteWithSubtasks task={task} subtasks={open} lookup={lookup} onConfirm={() => setAsking(false)} onClose={() => setAsking(false)} />}
    </section>
  )
}
