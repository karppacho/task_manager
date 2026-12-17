import { ENABLED_TASK_STATUSES, TASK_STATUS_LABELS } from '@task-manager/shared/model'
import { useLayoutEffect, useRef } from 'react'
import { PersonLink } from '../people/PersonLink'
import type { Lookup, TaskView } from '../workspace'
import { attentionFirst, NO_ATTENTION, type AttentionMap, type AttentionEntry } from '../tasks/attention/model'
import { AttentionReason } from '../tasks/attention/AttentionReason'
import { MoreButton, type MoreFinished } from './MoreFinished'
import { CalendarIcon, ChatMatchTag, OpenTitle, People, ProgressBar, STATUS_TONE, TaskFlags, taskPriorityClass, type TaskBadgeFilterHandler } from './TaskParts'
import { TaskCommentTotal, TaskTitleLine, type TaskDiscussionLinks } from './TaskTitleLine'
import { useOverflowScroll } from './scroll/useOverflowScroll'
import { ScrollArrows } from './scroll/ScrollArrows'
import { useKanbanArrowPosition } from './scroll/useKanbanArrowPosition'

const OPEN_COLUMNS = ENABLED_TASK_STATUSES.filter(status => status !== 'done')

interface Props {
  discussion?: TaskDiscussionLinks
  attention?: AttentionMap
  lookup?: Lookup
  views: TaskView[]
  /** Ids found only through the task chat (marked «найдено в переписке»). */
  chatOnly?: ReadonlySet<string>
  onOpen: (id: string) => void
  onFilter?: TaskBadgeFilterHandler
  /**
   * Passing this prop enables the fourth column («Показывать завершённые»).
   * `windowOnly` is shared with the list's finished group; the board has no caption for the window.
   */
  finished?: { windowOnly: boolean; more: MoreFinished | null }
}

export function BoardView({ views, onOpen, onFilter, chatOnly, finished, attention = NO_ATTENTION, lookup, discussion }: Props) {
  const viewport = useRef<HTMLDivElement>(null)
  const scroll = useOverflowScroll({ snapSelector: '.board-column', overflowViewport: viewport })
  useKanbanArrowPosition(viewport, scroll.overflow)
  const statuses = finished ? ENABLED_TASK_STATUSES : OPEN_COLUMNS
  const columns = statuses.map(status => ({
    status,
    rows: attentionFirst(views.filter(view => view.task.status === status), attention),
  }))
  const firstPopulated = columns.find(column => column.rows.length)?.status
  // Reveal the first matching column on a narrow board without scrolling the whole page
  // or snapping back on every workspace refresh.
  useLayoutEffect(() => {
    const scroller = viewport.current?.querySelector<HTMLElement>('.board-scroll')
    if (!scroller || !firstPopulated) return
    const column = scroller.querySelector<HTMLElement>(`[data-column="${firstPopulated}"]`)
    if (!column || scroller.scrollWidth <= scroller.clientWidth) return
    const bounds = scroller.getBoundingClientRect()
    const rect = column.getBoundingClientRect()
    if (rect.left < bounds.left || rect.right > bounds.right) {
      scroller.scrollLeft += rect.left - bounds.left + (rect.width - bounds.width) / 2
    }
  }, [firstPopulated, statuses])
  return (
    <div className={`kanban-area${scroll.overflow ? ' has-scroll' : ''}`} ref={viewport}>
    <ScrollArrows scroll={scroll} label="Прокрутка колонок канбана" beforeLabel="Предыдущая колонка" afterLabel="Следующая колонка" />
    <div className="board-scroll" ref={scroll.ref} id={scroll.id}>
      <div className="board">
        {columns.map(({ status, rows: column }) => {
          return (
            <section key={status} className="board-column" data-column={status} aria-label={TASK_STATUS_LABELS[status]}>
              <header className="board-column-head">
                <span className={`dot tone-${STATUS_TONE[status]}`} />
                <h2 className="mono-label">
                  {onFilter ? (
                    <button type="button" className="board-status-filter" onClick={() => onFilter({ kind: 'status', value: status })}>
                      {TASK_STATUS_LABELS[status]}
                    </button>
                  ) : TASK_STATUS_LABELS[status]}
                </h2>
                <span className="mono muted">{column.length}</span>
              </header>
              {column.map((view) => (
                <TaskCard key={view.task.id} view={view} onOpen={onOpen} onFilter={onFilter} inChat={chatOnly?.has(view.task.id) === true} attention={attention.get(view.task.id)} lookup={lookup} discussion={discussion} />
              ))}
              {column.length === 0 && <p className="board-empty">Пусто</p>}
              {status === 'done' && finished?.more && <MoreButton more={finished.more} className="board-more" />}
            </section>
          )
        })}
      </div>
    </div>
    </div>
  )
}

function TaskCard({ view, onOpen, onFilter, inChat, attention, lookup, discussion }: { view: TaskView; onOpen: (id: string) => void; onFilter?: TaskBadgeFilterHandler; inChat: boolean; attention?: AttentionEntry; lookup?: Lookup; discussion?: TaskDiscussionLinks }) {
  const { task } = view
  const finished = task.status === 'done'
  return (
    <article className={`card task-card ${taskPriorityClass(view)}${attention ? ' is-attention' : ''}`}>
      <TaskTitleLine task={task} discussion={discussion}>
        <OpenTitle view={view} onOpen={onOpen} />
      </TaskTitleLine>
      <AttentionReason entry={attention} lookup={lookup} />
      <TaskFlags view={view} onFilter={onFilter} compact />
      {inChat && <div className="task-tags"><ChatMatchTag /></div>}
      {view.author.role !== 'owner' && (
        <span className="task-author">
          Постановщик — <PersonLink user={view.author} />
        </span>
      )}
      {view.progress.total > 0 && <ProgressBar progress={view.progress} finished={finished} />}
      <div className="task-footer">
        <span className={`mono due${view.overdue ? ' is-overdue' : ''}`}>
          <CalendarIcon />
          {view.dueLabel}
        </span>
        <TaskCommentTotal count={task.commentCount} />
        <People view={view} />
      </div>
    </article>
  )
}
