import { TASK_STATUS_LABELS, type UserDto } from '@task-manager/shared/model'
import { plural, yearIfOther } from '../dates'
import { findUser, fullName, resolveTask, type Lookup } from '../workspace'
import { ListGroupHeader } from './ListView'
import { Avatar, TaskFlags, taskPriorityClass } from './TaskParts'
import { TaskCommentTotal, TaskTitleLine, type TaskDiscussionLinks } from './TaskTitleLine'
import { searchReviewQueue, type ReviewQueueItem } from './reviewQueue'
import './tasksNavigation.css'
import './review.css'
import { useBulkSelection } from '../tasks/useBulkSelection'
import { BulkTaskActions } from '../tasks/BulkTaskActions'
import { TaskSelector } from '../tasks/TaskSelector'
import { useContentGeneration } from '../personalData'

interface Props {
  discussion?: TaskDiscussionLinks
  queue: readonly ReviewQueueItem[]
  viewer: UserDto
  lookup: Lookup
  query: string
  onQuery: (query: string) => void
  onOpen: (id: string) => void
  onTasks: () => void
}

export function ReviewPage({ queue, viewer, lookup, query, onQuery, onOpen, onTasks, discussion }: Props) {
  const shown = searchReviewQueue(queue, query, lookup)
  const content = useContentGeneration()
  const bulk = useBulkSelection(shown.map(row => row.task), JSON.stringify([viewer.id, viewer.role, viewer.rights, content, 'review', query]))
  return <section className="review-page" aria-label="Проверка">
    <header className="page-head tasks-navigation-head">
      <div className="page-head-title">
        <span className="mono-label with-checker">{`Task manager · ${fullName(viewer)}`}</span>
        <h1><span className="marker">Проверка</span></h1>
      </div>
    </header>
    <div className="review-toolbar">
      <label className="search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
        <input type="search" aria-label="Поиск задач на проверке" placeholder="Поиск на проверке" data-testid="review-search" value={query} onChange={event => onQuery(event.target.value)} />
      </label>
      <div className="tasks-navigation-summary">
        <span className="muted" role="status" data-testid="queue-count">
          {query.trim()
            ? `${plural(shown.length, ['Найдена', 'Найдено', 'Найдено'])} ${shown.length} ${plural(shown.length, ['задача', 'задачи', 'задач'])} из ${queue.length}`
            : `На проверке · ${queue.length}`}
        </span>
        <details className="tasks-count-note">
          <summary aria-label="Что входит в проверку" title="О проверке"><span aria-hidden="true">ⓘ</span></summary>
          <div className="card"><p>Поставленные вами задачи, по которым сдан результат и ожидается ваше решение.</p></div>
        </details>
      </div>
    </div>
    <BulkTaskActions key={bulk.context} bulk={bulk} viewer={viewer} />
    {shown.length > 0 ? <div className="list tasks-list" data-testid="review-queue">
      <section className="card list-group" aria-label="Моя очередь проверки">
        <ListGroupHeader title="Ожидают решения" count={shown.length} dateLabel="Сдано" />
        {shown.map(({ task, parentLabel }) => {
          const view = resolveTask(task, lookup)
          const responsible = findUser(lookup, task.responsibleId)
          const at = task.lastSubmittedAt ? new Date(task.lastSubmittedAt) : null
          const submitted = at && !Number.isNaN(at.getTime()) ? new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', ...yearIfOther(at, lookup.now), timeZone: 'Europe/Moscow' }).format(at) : '—'
          return <div key={task.id} className={`list-row ${taskPriorityClass(view)}${bulk.selection.ids.has(task.id) ? ' is-bulk-selected' : ''}`} data-testid="review-row" data-task-id={task.id}>
            <TaskSelector task={task} selection={bulk.selection} />
            <div className="list-row-title">
              <TaskTitleLine task={task} discussion={discussion}>
                <button type="button" className="task-open" data-task-id={task.id} onClick={() => onOpen(task.id)}>{task.title}</button>
              </TaskTitleLine>
              {task.resultComment && <p className="list-row-description">{task.resultComment}</p>}
              <span className="list-row-meta">
                {parentLabel && <span className="tag tone-slate review-parent">{parentLabel}</span>}
                <TaskFlags view={view} withStatus={false} />
                <TaskCommentTotal count={task.commentCount} />
              </span>
            </div>
            <div className="list-row-facts">
              <span className="tag tone-sand task-status-review">{TASK_STATUS_LABELS.review}</span>
              <span className="list-row-owner"><Avatar user={responsible} /><span className="list-row-owner-name">{fullName(responsible)}</span></span>
              <span className="mono due">{submitted}</span>
            </div>
            <span className="list-row-progress mono muted">—</span>
          </div>
        })}
      </section>
    </div> : <section className="card list-empty review-empty" data-testid="review-empty">
      <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 3h6v3H9zM8 13l3 3 5-6" /></svg>
      <h2>{query.trim() ? 'Ничего не найдено' : 'На проверке пока нет задач'}</h2>
      <p>{query.trim() ? 'Измените поисковый запрос.' : 'Когда по поставленной вами задаче сдадут результат, она появится здесь.'}</p>
      {!query.trim() && <button type="button" className="btn btn-secondary" onClick={onTasks}>К списку задач</button>}
    </section>}
  </section>
}
