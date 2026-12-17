import { responsibleIdsOf } from '@task-manager/shared/model'
import { useState, type ReactNode } from 'react'
import { PRIORITY_LABELS, TASK_STATUS_LABELS, avatarUrl, type Priority, type Progress, type Task, type TaskStatus, type UserDto } from '@task-manager/shared/model'
import { findUser, fullName, initials, type Lookup, type TaskView } from '../workspace'
import { ErrorNote, Sheet } from './ui'
import { DecoratedAvatar } from './personBadges'
export { PersonActionRow, PersonStatus } from './personBadges'

/** Statuses reuse the vehicle-class pastels from the guide. */
export const STATUS_TONE: Record<TaskStatus, string> = {
  new: 'slate',
  in_progress: 'blue',
  review: 'blue',
  done: 'green',
}

export type TaskBadgeFilter =
  | { kind: 'priority'; value: Priority }
  | { kind: 'status'; value: TaskStatus; cancelled?: boolean }
  | { kind: 'division'; value: string | null }

export type TaskBadgeFilterHandler = (filter: TaskBadgeFilter) => void

/** Only list/board opt in; task-panel badges remain ordinary spans. */
export function FilterableTag({ className = '', label, onClick, children }: {
  className?: string
  label: string
  onClick?: () => void
  children: ReactNode
}) {
  const tag = <span className={`tag ${className}`}>{children}</span>
  if (!onClick) return tag
  return (
    <button type="button" className="task-filter-tag" aria-label={label} title={label} onClick={event => {
      event.stopPropagation()
      onClick()
    }}>
      {tag}
    </button>
  )
}

export function StatusTag({ view, onFilter }: { view: TaskView; onFilter?: TaskBadgeFilterHandler }) {
  const { status, cancelled } = view.task
  const label = status === 'done' && cancelled ? 'Отменена' : TASK_STATUS_LABELS[status]
  return (
    <FilterableTag className={`tone-${status === 'done' && cancelled ? 'sand' : STATUS_TONE[status]} task-status-${status}`} label={`Статус: ${label}`} onClick={onFilter ? () => onFilter({ kind: 'status', value: status, cancelled: status === 'done' && cancelled }) : undefined}>
      <span className="task-tag-label">{label}</span>
    </FilterableTag>
  )
}

/** Keep the existing active-hot rule: finished hot tasks keep their neutral presentation. */
export function taskPriorityClass(view: TaskView): string {
  const tone = view.hot ? 'hot' : view.task.priority === 'hot' ? 'inactive' : view.task.priority
  return `task-priority priority-${tone}`
}

export function FlameIcon() {
  return (
    <svg className="priority-flame" width="12" height="14" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M8 0c1 4-2 5-2 8 0 1 1 2 2 2 2-1 2-3 2-4 3 3 4 5 3 8-2 6-11 5-12 0-1-4 1-6 3-8 0 3 0 4 1 4C3 6 8 5 8 0Z" />
    </svg>
  )
}

export function PriorityTag({ view, onFilter }: { view: TaskView; onFilter?: TaskBadgeFilterHandler }) {
  const priority = view.hot ? 'hot' : view.task.priority
  const label = PRIORITY_LABELS[priority]
  return (
    <FilterableTag className={`tag-priority ${taskPriorityClass(view)}${view.hot ? ' tag-hot' : ''}`} label={`Приоритет: ${label}`} onClick={onFilter ? () => onFilter({ kind: 'priority', value: priority }) : undefined}>
      {view.hot && <FlameIcon />}
      <span className="task-tag-label">{label}</span>
    </FilterableTag>
  )
}

function TaskDivisionTag({ view, onFilter }: { view: TaskView; onFilter?: TaskBadgeFilterHandler }) {
  const { task, divisionLabel } = view
  if (task.divisionScope === 'unspecified' || !divisionLabel) return null
  const selection = task.divisionScope === 'division' ? task.divisionId : task.divisionScope
  return (
    <FilterableTag label={`Подразделение задачи: ${divisionLabel}`} onClick={onFilter ? () => onFilter({ kind: 'division', value: selection }) : undefined}>
      <span className="task-tag-label">{divisionLabel}</span>
    </FilterableTag>
  )
}

/**
 * Priority (every level, so «Средний» is not mistaken for «no priority»), acceptance, overdue, cancelled and document marks.
 * `withStatus={false}` where a StatusTag stands beside (the card's head, a row of «Список»): the marks do not repeat what it says,
 * «Ожидает принятия» and «Отменена» (03.11: the card's head had «Ожидает принятия» twice). «Отказ» is no status and stays.
 */
export function TaskFlags({ view, withStatus = true, compact = false, onFilter }: {
  view: TaskView
  withStatus?: boolean
  compact?: boolean
  onFilter?: TaskBadgeFilterHandler
}) {
  const { task } = view
  const done = task.status === 'done'
  const hasExtra = Boolean(task.status === 'new' && task.declinedAt) || view.overdue || withStatus && done && task.cancelled || task.requiresDocument && !done
  const extra = (
    <>
      {task.status === 'new' && task.declinedAt && <span className="tag tag-declined">Отказ</span>}
      {view.overdue && <span className="tag tag-overdue">Просрочено</span>}
      {withStatus && done && task.cancelled && (
        <FilterableTag className="tag-cancelled" label="Статус: Отменена" onClick={onFilter ? () => onFilter({ kind: 'status', value: 'done', cancelled: true }) : undefined}>Отменена</FilterableTag>
      )}
      {task.requiresDocument && !done && <span className="tag tag-doc">Нужен документ</span>}
    </>
  )
  if (compact) return (
    <>
      <div className="task-tags task-card-meta">
        <PriorityTag view={view} onFilter={onFilter} />
        <TaskDivisionTag view={view} onFilter={onFilter} />
      </div>
      {hasExtra && <div className="task-tags task-card-extra">{extra}</div>}
    </>
  )
  return (
    <>
      <PriorityTag view={view} onFilter={onFilter} />
      {task.status === 'new' && !task.declinedAt && withStatus && (
        <FilterableTag className="tag-waiting" label="Статус: Ожидает принятия" onClick={onFilter ? () => onFilter({ kind: 'status', value: 'new' }) : undefined}>
          <span className="task-tag-label">Ожидает принятия</span>
        </FilterableTag>
      )}
      {extra}
      <TaskDivisionTag view={view} onFilter={onFilter} />
    </>
  )
}

/** Shown on a task that is in the list only because the search found its words in the task chat. */
export const ChatMatchTag = () => <span className="tag tag-chat">найдено в переписке</span>

/** Every person's circle (lists, cards, chats): the photo when there is one, otherwise the initials. */
interface AvatarProps {
  user: UserDto
  small?: boolean
  large?: boolean
  className?: string
}

export function Avatar(props: AvatarProps) {
  return <DecoratedAvatar userId={props.user.id} name={fullName(props.user)}><AvatarImage {...props} /></DecoratedAvatar>
}

/** Photo or initials without workload or award controls, e.g. beside «Вы» in a personal report. */
export function AvatarImage({ user, small = false, large = false, className }: AvatarProps) {
  // A photo that fails to load falls back to the initials; a new photo (new version) gets a fresh try.
  const [failedVersion, setFailedVersion] = useState<string | null>(null)
  const src = user.avatarVersion && user.avatarVersion !== failedVersion ? avatarUrl(user) : null
  const classes = ['avatar', small && 'avatar-sm', large && 'avatar-lg', className].filter(Boolean).join(' ')
  return (
    <span className={classes} title={fullName(user)}>
      {src ? <img className="avatar-img" src={src} alt="" loading="lazy" onError={() => setFailedVersion(user.avatarVersion)} /> : initials(user)}
    </span>
  )
}

/** Small coexecutor avatars, then the responsible. */
export function People({ view }: { view: TaskView }) {
  return (
    <span className="people">
      {view.coexecutors.map((user) => (
        <Avatar key={user.id} user={user} small />
      ))}
      {(view.responsibles ?? [view.responsible]).map(user => <Avatar key={user.id} user={user} />)}
    </span>
  )
}

export function ProgressBar({ progress, finished }: { progress: Progress; finished: boolean }) {
  return (
    <span className="progress" title="Подзадачи и чек-лист">
      <span className="progress-track">
        <span className={`progress-fill${finished ? ' is-finished' : ''}`} style={{ width: `${Math.round(100 * progress.ratio)}%` }} />
      </span>
      <span className="mono">
        {progress.done}/{progress.total}
      </span>
    </span>
  )
}

/** Title as a button whose hit area stretches over the whole card or row. */
export function OpenTitle({ view, onOpen, as: Tag = 'h3' }: { view: TaskView; onOpen: (id: string) => void; as?: 'h3' | 'span' }) {
  const finished = view.task.status === 'done'
  return (
    <Tag className={`task-title${finished ? ' is-finished' : ''}`}>
      <button type="button" className="task-open" onClick={() => onOpen(view.task.id)}>
        {view.task.title}
      </button>
    </Tag>
  )
}

/** Subtasks inside the parent's panel: title opens the subtask, then responsible and status. */
export function SubtaskList({ subtasks, lookup, onOpenTask, onEdit, modern = false, editDisabled = false, canEdit }: { subtasks: Task[]; lookup: Lookup; onOpenTask: (id: string) => void; onEdit?: (task: Task) => void; modern?: boolean; editDisabled?: boolean; canEdit?: (task: Task) => boolean }) {
  return (
    <ul className="panel-subtasks">
      {subtasks.map((s) => (
        modern ? <li key={s.id} className="task-card-subtask"><div><button type="button" className="task-card-subtask-open" data-task-id={s.id} onClick={() => onOpenTask(s.id)}>{s.title}</button><span className={`task-card-subtask-status tag tone-${s.status === 'done' ? 'green' : STATUS_TONE[s.status]}`}>{s.status === 'done' && s.cancelled ? 'Отменена' : TASK_STATUS_LABELS[s.status]}</span>{onEdit && (!canEdit || canEdit(s)) && <button type="button" className="icon-button icon-button-edit" aria-label={`Изменить подзадачу «${s.title}»`} disabled={editDisabled || s.status === 'done' || s.status === 'review'} aria-describedby={editDisabled ? 'task-card-freeze-reason' : undefined} onClick={() => onEdit(s)}>✎</button>}</div><span className="muted">{responsibleIdsOf(s).map(id => fullName(findUser(lookup, id))).join(', ')}</span></li> : <li key={s.id}>
          <button type="button" className={`task-open task-title${s.status === 'done' ? ' is-finished' : ''}`} onClick={() => onOpenTask(s.id)}>
            {s.title}
          </button>
          <span className="muted">
            {responsibleIdsOf(s).map(id => fullName(findUser(lookup, id))).join(', ')} · {TASK_STATUS_LABELS[s.status]}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** The open subtasks as «title — assignee»: in the confirmation and in the explanation to the responsible. */
export function OpenSubtasks({ subtasks, lookup }: { subtasks: Task[]; lookup: Lookup }) {
  return (
    <ul className="open-subtasks">
      {subtasks.map((s) => (
        <li key={s.id}>
          <span className="open-subtask-title">{s.title}</span> <span className="muted">— {responsibleIdsOf(s).map(id => fullName(findUser(lookup, id))).join(', ')}</span>
        </li>
      ))}
    </ul>
  )
}

/** What the responsible reads instead of a «Завершить» that cannot work: only the author or the owner closes a task over open subtasks. */
export function SubtasksBlock({ subtasks, lookup }: { subtasks: Task[]; lookup: Lookup }) {
  return (
    <div className="open-subtasks-note" data-help="task.subtasks-open">
      <p className="muted">Сначала закройте подзадачи или попросите постановщика завершить задачу вместе с ними.</p>
      <OpenSubtasks subtasks={subtasks} lookup={lookup} />
    </div>
  )
}

/** «Завершить вместе с подзадачами?» — the author or the owner confirms; `error` is the server's answer to the confirmation. */
export function CompleteWithSubtasks(props: {
  task: Task
  subtasks: Task[]
  lookup: Lookup
  busy?: boolean
  error?: unknown
  onConfirm: () => void
  onClose: () => void
  onOpenTask?: (id: string) => void
}) {
  const { task, subtasks, lookup, busy, error, onConfirm, onClose, onOpenTask } = props
  // Said only when there is something to tick: the task's or a subtask's checklist has open items.
  const ticks = [task, ...subtasks].some((t) => t.checklist.done < t.checklist.total)
  return (
    <Sheet title="Завершить вместе с подзадачами?" onClose={onClose}>
      <div className="form">
        <p>Эти подзадачи ещё не закрыты, они завершатся вместе с основной задачей:</p>
        <OpenSubtasks subtasks={subtasks} lookup={lookup} />
        {ticks && <p className="muted">Неотмеченные пункты чек-листа задачи и подзадач будут отмечены выполненными.</p>}
        <ErrorNote error={error} lookup={lookup} onOpenTask={onOpenTask} />
        <div className="form-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onConfirm}>
            Завершить
          </button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Отмена
          </button>
        </div>
      </div>
    </Sheet>
  )
}

export function CalendarIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M3 10h18M8 3v4M16 3v4" />
    </svg>
  )
}

export function ChatIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
    </svg>
  )
}
