import { employeeTaskCategory, employeeTaskExecutorIds, type Task, type UserDto } from '@task-manager/shared/model'
import { formatDay } from '../dates'
import { Avatar, OpenTitle } from '../components/TaskParts'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { fullName, resolveTask, type Lookup, type TaskView } from '../workspace'
import { Icon } from './icons'
import { authorLabel, closedDay, dueLeft, remainingTone, statusPlaque } from './model'
import { personTint, tintClass } from './palette'

interface Props {
  tasks: Task[]
  lookup: Lookup
  /** Whose page it is: their own tasks are «Сам». */
  person: UserDto
  /** The viewer's tasks are «От меня». */
  viewerId: string
  /** The list of closed tasks: the last column says when each was closed instead of how much time is left. */
  closed: boolean
  /** What to say when there are no tasks under the filter. */
  empty: string
  onOpen: (taskId: string) => void
  /** Unified employee navigation, supplied by A; old callers keep the existing sheet fallback. */
  onOpenEmployee?: (userId: string) => void
}

/**
 * The tasks of an employee: the task, its author, the status, the deadline and «Осталось» with a bar of how much of the time
 * from setting the task to its deadline has gone. A phone gets each row as a card (container query in offices.css).
 */
export function TaskTable({ tasks, lookup, person, viewerId, closed, empty, onOpen, onOpenEmployee }: Props) {
  if (tasks.length === 0) return <p className="card list-empty">{empty}</p>
  return (
    <div className="card office-tasks" role="list" aria-label="Задачи сотрудника">
      <div className="office-tasks-head" aria-hidden="true">
        <span>Задача</span>
        <span>Автор</span>
        <span>Статус</span>
        <span>Срок</span>
        <span>{closed ? 'Закрыта' : 'Осталось'}</span>
      </div>
      {tasks.map((task) => (
        <TaskRow key={task.id} view={resolveTask(task, lookup)} lookup={lookup} person={person} viewerId={viewerId} onOpen={onOpen} onOpenEmployee={onOpenEmployee} />
      ))}
    </div>
  )
}

function TaskRow({ view, lookup, person, viewerId, onOpen, onOpenEmployee }: { view: TaskView; lookup: Lookup; person: UserDto; viewerId: string; onOpen: (taskId: string) => void; onOpenEmployee?: (userId: string) => void }) {
  const openCard = useOpenEmployee()
  const openEmployee = onOpenEmployee ?? openCard
  const { task } = view
  const executors = employeeTaskExecutorIds(task)
  const parent = task.parentId ? lookup.tasks.get(task.parentId) : undefined
  const status = statusPlaque(task, lookup.now)
  return (
    <div className="office-task" role="listitem">
      <div className="office-task-title">
        <span className="office-task-icon" aria-hidden="true">
          <Icon name="document" size={18} />
        </span>
        <span className="office-task-name">
          <OpenTitle view={view} onOpen={onOpen} as="span" />
          <span className="office-task-meta">
            {view.hot && <span className="tag tag-hot">Горит</span>}
            {employeeTaskCategory(task) === 'common' && <span className="tag task-card-shared">Общая</span>}
            {executors.length > 1 && <span className="muted">Исполнителей: {executors.length}</span>}
            {task.status === 'new' && task.declinedAt && <span className="tag tag-declined">Отказ</span>}
            {parent && <span className="muted">Подзадача: «{parent.title}»</span>}
          </span>
        </span>
      </div>
      {/* Table cells on a wide list; the lines under the title once the rows turn into cards. */}
      <div className="office-task-facts">
        <span className="office-task-author">
          <Avatar user={view.author} className={`office-avatar ${tintClass(personTint(view.author.id))}`} />
          <button type="button" className="person-link" onClick={() => openEmployee(view.author.id)}>
            {authorLabel(task.authorId, person.id, viewerId, fullName(view.author))}
          </button>
        </span>
        <span className={`office-status is-${status.tone}`}>{status.label}</span>
        <span className={`mono due${view.overdue ? ' is-overdue' : ''}`}>{view.dueLabel}</span>
      </div>
      <TimeLeft view={view} now={lookup.now} />
    </div>
  )
}

/** The plaque («Осталось 3 ч», «Просрочка 21 ч» or when it was closed) and under it the bar, coloured as the plaque. */
function TimeLeft({ view, now }: { view: TaskView; now: Date }) {
  const { task } = view
  const tone = remainingTone(task, now)
  if (task.status === 'done') {
    const day = closedDay(task)
    return (
      <span className="office-left">
        <span className={`office-left-label is-${tone}`}>{day ? `Закрыта ${formatDay(day)}` : 'Закрыта'}</span>
        <span className="progress-track office-left-bar">
          <span className={`progress-fill is-${tone}`} style={{ width: '100%' }} />
        </span>
      </span>
    )
  }
  const left = dueLeft(task, now)
  return (
    <span className="office-left">
      <span className={`office-left-label is-${tone}`}>{left.label}</span>
      <span className="progress-track office-left-bar" title="Сколько времени от постановки до срока уже прошло">
        <span className={`progress-fill is-${tone}`} style={{ width: `${Math.round(100 * left.ratio)}%` }} />
      </span>
    </span>
  )
}
