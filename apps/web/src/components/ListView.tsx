import type { DirectoryItem } from '@task-manager/shared/model'
import { byCompletion } from '../archive'
import { plural } from '../dates'
import '../tasks/taskLists.css'
import { PersonLink } from '../people/PersonLink'
import { MoreResponsibles } from './MoreResponsibles'
import type { Lookup, TaskView } from '../workspace'
import { attentionListRows, NO_ATTENTION, type AttentionMap, type AttentionEntry } from '../tasks/attention/model'
import { AttentionReason } from '../tasks/attention/AttentionReason'
import { MoreButton, type MoreFinished } from './MoreFinished'
import { TaskSelector } from '../tasks/TaskSelector'
import type { TaskSelection } from '../tasks/useBulkSelection'
import { TaskCommentTotal, TaskTitleLine, type TaskDiscussionLinks } from './TaskTitleLine'
import { Avatar, ChatMatchTag, FilterableTag, FlameIcon, OpenTitle, ProgressBar, StatusTag, TaskFlags, taskPriorityClass, type TaskBadgeFilterHandler } from './TaskParts'

interface Props {
  discussion?: TaskDiscussionLinks
  selection?: TaskSelection
  attention?: AttentionMap
  lookup?: Lookup
  units: DirectoryItem[]
  views: TaskView[]
  /** Ids found only through the task chat (marked «найдено в переписке»). */
  chatOnly?: ReadonlySet<string>
  onOpen: (id: string) => void
  onFilter?: TaskBadgeFilterHandler
  onToggleUnread?: () => void
  unreadOnly?: boolean
  /**
   * The finished tasks are on screen («Показать завершённые», «Статус = Завершена», a closing period): they stand apart from the
   * open ones, in a group of their own, newest completion first. `windowOnly`: just the span the workspace holds («Завершённые за 30
   * дней»); `more` is «Показать ещё» for the older ones, if there are any.
   */
  finished?: { windowOnly: boolean; more: MoreFinished | null }
}

const NO_UNIT: DirectoryItem = { id: '', name: 'Без отдела' }

/** Open tasks grouped by the unit of the responsible, in the order of the units list; the finished ones in a group of their own. */
export function ListView({ units, views, onOpen, onFilter, onToggleUnread, unreadOnly = false, chatOnly, finished, attention = NO_ATTENTION, lookup, selection, discussion }: Props) {
  const { unseen, open, closed: readClosed } = attentionListRows(views, attention, finished !== undefined)
  const closed = readClosed.sort(byCompletion)
  const groups = [...units, NO_UNIT]
    .map((unit) => ({ unit, views: open.filter((view) => (view.unit?.id ?? '') === unit.id) }))
    .filter((group) => group.views.length > 0)
  const showFinished = finished !== undefined && (closed.length > 0 || finished.more !== null)

  if (groups.length === 0 && !showFinished && unseen.length === 0) return <p className="card list-empty">Под фильтр не попала ни одна задача.</p>

  return (
    <div className="list tasks-list">
      {unseen.length > 0 && (
        <UnitGroup
          unit={{ id: 'attention', name: 'С новыми событиями' }}
          views={unseen}
          onOpen={onOpen}
          onFilter={onFilter}
          chatOnly={chatOnly}
          attention={attention}
          lookup={lookup}
          selection={selection}
          discussion={discussion}
          attentionGroup={{ onToggleUnread, unreadOnly }}
        />
      )}
      {groups.map((group) => (
        <UnitGroup key={group.unit.id} unit={group.unit} views={group.views} onOpen={onOpen} onFilter={onFilter} chatOnly={chatOnly} selection={selection} discussion={discussion} />
      ))}
      {showFinished && <FinishedGroup views={closed} windowOnly={finished.windowOnly} more={finished.more} onOpen={onOpen} onFilter={onFilter} chatOnly={chatOnly} selection={selection} discussion={discussion} />}
    </div>
  )
}

interface AttentionGroup {
  onToggleUnread?: () => void
  unreadOnly: boolean
}

export function ListGroupHeader({ title, count, dateLabel = 'Срок', hot = 0, overdue = 0, onFilter, attentionGroup }: {
  title: string
  count: number
  dateLabel?: 'Срок' | 'Сдано'
  hot?: number
  overdue?: number
  onFilter?: TaskBadgeFilterHandler
  attentionGroup?: AttentionGroup
}) {
  const countLabel = `${count} ${plural(count, ['задача', 'задачи', 'задач'])}`
  const attentionNote = 'Из всех отделов · в выбранной сортировке'
  const attentionAction = attentionGroup?.unreadOnly ? 'Снять фильтр по новым событиям' : 'Показать только задачи с новыми событиями'
  const badge = <><span>{title}</span>{' '}<span className="section-qty">{count}</span></>

  return (
    <header className="list-columns unified-header">
      <div className="column-task">
        <span className="col-caption mono-label" aria-hidden="true">Задача</span>
        <div className="section-name">
          <h2 className="section-heading">
            {attentionGroup?.onToggleUnread ? (
              <button
                type="button"
                className="section-label has-events"
                aria-pressed={attentionGroup.unreadOnly}
                aria-label={`${title} · ${countLabel}`}
                title={`${attentionAction}. ${attentionNote}`}
                onClick={attentionGroup.onToggleUnread}
              >
                {badge}
              </button>
            ) : (
              <span className={attentionGroup ? 'section-label has-events' : 'section-label'} title={attentionGroup ? attentionNote : undefined}>
                {badge}
              </span>
            )}
          </h2>
          <span className="list-group-count" aria-hidden={attentionGroup?.onToggleUnread ? true : undefined}>{countLabel}</span>
          {hot > 0 && (
            <FilterableTag className="tag-hot tag-priority priority-hot" label="Приоритет: Горит" onClick={onFilter ? () => onFilter({ kind: 'priority', value: 'hot' }) : undefined}>
              <FlameIcon />Горит · {hot}
            </FilterableTag>
          )}
          {overdue > 0 && <span className="tag tag-overdue">Просрочено · {overdue}</span>}
        </div>
      </div>
      <span className="col-caption mono-label" aria-hidden="true">Статус</span>
      <span className="col-caption mono-label" aria-hidden="true">Ответственный</span>
      <span className="col-caption mono-label" aria-hidden="true">{dateLabel}</span>
      <span className="col-caption mono-label list-row-progress" aria-hidden="true">Прогресс</span>
    </header>
  )
}

function UnitGroup({ unit, views, onOpen, onFilter, chatOnly, attention = NO_ATTENTION, lookup, attentionGroup, selection, discussion }: { unit: DirectoryItem; views: TaskView[]; onOpen: (id: string) => void; onFilter?: TaskBadgeFilterHandler; chatOnly?: ReadonlySet<string>; attention?: AttentionMap; lookup?: Lookup; attentionGroup?: AttentionGroup; selection?: TaskSelection; discussion?: TaskDiscussionLinks }) {
  const hot = views.filter((view) => view.hot).length
  const overdue = views.filter((view) => view.overdue).length

  return (
    <section className="card list-group" aria-label={unit.name}>
      <ListGroupHeader title={unit.name} count={views.length} hot={hot} overdue={overdue} onFilter={onFilter} attentionGroup={attentionGroup} />
      {views.map((view) => (
        <ListRow key={view.task.id} view={view} onOpen={onOpen} onFilter={onFilter} inChat={chatOnly?.has(view.task.id) === true} attention={attention.get(view.task.id)} lookup={lookup} selection={selection} discussion={discussion} />
      ))}
    </section>
  )
}

/** «Завершённые за 30 дней»; once older ones are asked for (a search, a period, «Показать ещё») it is just «Завершённые». */
function FinishedGroup({
  views,
  windowOnly,
  more,
  onOpen,
  onFilter,
  chatOnly,
  selection,
  discussion,
}: {
  views: TaskView[]
  windowOnly: boolean
  more: MoreFinished | null
  onOpen: (id: string) => void
  onFilter?: TaskBadgeFilterHandler
  chatOnly?: ReadonlySet<string>
  selection?: TaskSelection
  discussion?: TaskDiscussionLinks
}) {
  const title = windowOnly ? 'Завершённые за 30 дней' : 'Завершённые'
  return (
    <section className="card list-group list-finished" aria-label={title}>
      <ListGroupHeader title={title} count={views.length} />
      {views.map((view) => (
        <ListRow key={view.task.id} view={view} onOpen={onOpen} onFilter={onFilter} inChat={chatOnly?.has(view.task.id) === true} selection={selection} discussion={discussion} />
      ))}
      {views.length === 0 && <p className="list-finished-empty muted">{windowOnly ? 'За 30 дней ничего не завершено.' : 'Завершённых задач по этим условиям нет.'}</p>}
      {more && <MoreButton more={more} className="list-more" />}
    </section>
  )
}

function ListRow({ view, onOpen, onFilter, inChat, attention, lookup, selection, discussion }: { view: TaskView; onOpen: (id: string) => void; onFilter?: TaskBadgeFilterHandler; inChat: boolean; attention?: AttentionEntry; lookup?: Lookup; selection?: TaskSelection; discussion?: TaskDiscussionLinks }) {
  const { task } = view
  const team = view.responsibles ?? [view.responsible]
  const characters = Array.from(task.description.replace(/\s+/gu, ' ').trim())
  const description = characters.slice(0, 120).join('') + (characters.length > 120 ? '…' : '')
  return (
    <div className={`list-row ${taskPriorityClass(view)}${attention ? ' is-attention' : ''}${selection?.ids.has(task.id) ? ' is-bulk-selected' : ''}`} data-task-id={task.id}>
      <TaskSelector task={task} selection={selection} />
      <div className="list-row-title">
        <TaskTitleLine task={task} discussion={discussion}>
          <OpenTitle view={view} onOpen={onOpen} as="span" />
        </TaskTitleLine>
        {description && <p className="list-row-description">{description}</p>}
        <AttentionReason entry={attention} lookup={lookup} />
        <span className="list-row-meta">
          <TaskFlags view={view} withStatus={false} onFilter={onFilter} />
          {inChat && <ChatMatchTag />}
          <TaskCommentTotal count={task.commentCount} />
        </span>
      </div>
      {/* Table cells on a wide list; one line under the title once the list turns into cards. */}
      <div className="list-row-facts">
        <StatusTag view={view} onFilter={onFilter} />
        <span className="list-row-owner">
          <Avatar user={view.responsible} />
          {team.length > 1 ? (
            <span className="team-summary-main">
              <PersonLink user={view.responsible} />
              <MoreResponsibles users={team} />
            </span>
          ) : <PersonLink user={view.responsible} className="list-row-owner-name" />}
        </span>
        <span className={`mono due${view.overdue ? ' is-overdue' : ''}`}>{view.dueLabel}</span>
      </div>
      <span className="list-row-progress">
        {view.progress.total > 0 ? <ProgressBar progress={view.progress} finished /> : <span className="mono muted">—</span>}
      </span>
    </div>
  )
}
