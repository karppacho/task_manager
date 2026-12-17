import { responsibleIdsOf } from '@task-manager/shared/model'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { closeTopLayer, useLayer } from '../nav'
import { registerOverlayRoot } from '../nav/overlayRoots'
import {
  DUE_FILTERS,
  DUE_FILTER_LABELS,
  NO_FILTERS,
  PRIORITIES,
  PRIORITY_LABELS,
  TASK_SORTS,
  TASK_SORT_LABELS,
  ENABLED_TASK_STATUSES,
  TASK_STATUS_LABELS,
  filterTasks,
  hasClosedPeriod,
  matchedOnlyInChat,
  sortTasks,
  type DueFilter,
  type Priority,
  type TaskFilters,
  type TaskSort,
  type TaskStatus,
  type UserDto,
  type WorkspaceDto,
} from '@task-manager/shared/model'
import { DEMO } from '../api'
import { taskExtrasApi } from '../api/server'
import { useAppActions } from '../appActions'
import { PHONE_QUERY, useMedia } from '../useMedia'
import { byCompletion, historyQueryOf, isOlderDone, showsDone } from '../archive'
import { matchingHistoryRows, standaloneTaskRows } from '../historyTasks'
import { tourRunning } from '../help/engine/activity'
import { PlacesTab } from '../offices/PlacesTab'
import { batchUrlWrites, useUrlState } from '../urlState'
import { buildLookup, byName, fullName, resolveTask, canViewerSee, type Lookup, type TaskView } from '../workspace'
import { BoardView } from './BoardView'
import { ListView } from './ListView'
import { useBulkSelection } from '../tasks/useBulkSelection'
import { BulkTaskActions } from '../tasks/BulkTaskActions'
import { useTaskHistory } from './useTaskHistory'
import { saveSetting, type TasksView } from './tasksView'
import '../tasks/tasks.css'
import { taskDivisionSelection } from '../structure/taskDivisionFilter'
import { useDivisionFilters } from '../structure/useDivisionFilters'
import { contentGeneration, useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import type { TaskBadgeFilter } from './TaskParts'
import { filterCancelledOnly } from '../tasks/cancelledOnly'
import { useTaskAttention } from '../tasks/attention/context'
import { attentionInTaskOrder } from '../tasks/attention/model'
import { ErrorNote } from './ui'
import { plural } from '../dates'
import { inDuePeriod, inTaskScope, taskCategory, TASK_CATEGORIES, type TaskCategory } from './navigationTasks'
import { matchesTaskListScope } from './taskListScope'
import { PeriodControl } from './period/PeriodControl'
import { DateInput } from './period/DateInput'
import { formatDate, isIsoDate, parsePeriodPreset, periodBounds, type PeriodValue } from './period/period'
import './tasksNavigation.css'
import type { TaskDiscussionLinks } from './TaskTitleLine'

type QuickFilter = 'all' | 'hot' | 'overdue'
/** «Мои задачи» ('1'), «Поставленные мной» ('author') or every task the viewer can see (''). */
type Scope = '' | '1' | 'author'

interface FilterSheetValues {
  division: string | null
  responsibleId: string
  authorId: string
  unitId: string | null
  status: TaskStatus | ''
  cancelledOnly: '1' | ''
  priority: Priority | ''
  due: DueFilter | ''
  closedFrom: string
  closedTo: string
  sort: TaskSort
  scope: Scope
  quick: QuickFilter
  unreadOnly: '1' | ''
  resetOutside: boolean
  deadlinePeriod: PeriodValue
  showDone: boolean
}

const clearedSheet: FilterSheetValues = {
  division: null, responsibleId: '', authorId: '', unitId: null, status: '', cancelledOnly: '',
  priority: '', due: '', closedFrom: '', closedTo: '', sort: 'urgency', scope: '', quick: 'all',
  unreadOnly: '', resetOutside: true, deadlinePeriod: { preset: 'all', from: '', to: '' }, showDone: false,
}

// `anchor`: the switch's button for the «Помощь» tours (help/anchors.test.ts finds the names in this list).
const VIEWS: { id: TasksView; label: string; title: [string, string]; anchor: string }[] = [
  { id: 'places', label: 'Отделы', title: ['Отделы и', 'офисы'], anchor: 'nav.view-places' },
  { id: 'board', label: 'Канбан', title: ['Доска', 'задач'], anchor: 'nav.view-board' },
  { id: 'list', label: 'Список', title: ['Все', 'задачи'], anchor: 'nav.view-list' },
]

// Holds the scope ('1' or 'author'); the old name keeps a choice made before «Поставленные мной» existed.
const MINE_KEY = 'tasks.mineOnly'

// Address values are untrusted (old links, hand edits): anything unknown falls back to the default.
// A comma-separated list is read as its first value (the filters hold one value each for now).
const firstOf = (raw: string) => raw.split(',')[0] ?? ''
const oneOf =
  <T extends string>(allowed: readonly T[]) =>
  (raw: string): T | null =>
    allowed.find((value) => value === firstOf(raw)) ?? null

interface Props {
  discussion?: TaskDiscussionLinks
  taskScope?: 'my' | 'tasks'
  onNavigationStateChange?: (values: Record<string, string | null>) => void
  workspace: WorkspaceDto
  lookup: Lookup
  /** Top-level tasks the viewer can see. */
  visible: TaskView[]
  viewer: UserDto
  /** Demo only: «Смотреть как». */
  onViewerChange: (id: string) => void
  /** «Отделы», «Канбан» or «Список» (tasksView.ts); kept by MainScreen, which remembers what the switch chose. */
  view: TasksView
  onView: (view: TasksView) => void
  /** Whether the viewer gets «Отделы», the screen «Отделы и офисы» (offices/visibility.ts). */
  placesVisible: boolean
  unitId: string | null
  onUnitChange: (id: string | null) => void
  /** The responsible the board is narrowed to ('' = anyone). Kept by MainScreen, so that another screen can open the board on one person. */
  responsibleId: string
  onResponsibleChange: (id: string) => void
  onOpen: (id: string) => void
  onCreate: () => void
  reviewCount: number
  onReview: () => void
}

export function TasksPage({
  taskScope = 'tasks',
  discussion,
  onNavigationStateChange,
  workspace,
  lookup,
  visible,
  viewer,
  onViewerChange,
  view,
  onView: setView,
  unitId,
  onUnitChange,
  responsibleId,
  onResponsibleChange: setResponsibleId,
  onOpen,
  onCreate,
  reviewCount,
  onReview,
}: Props) {
  const content = useContentGeneration()
  const phone = useMedia(PHONE_QUERY)
  const attention = useTaskAttention()
  const [unreadOnly, setUnreadOnly] = useUrlState<'1' | ''>('unread', '', oneOf(['1']))
  // Explicit legacy mine URLs still work. The new sections start with every task in their authorized scope.
  const scopeDefault: Scope = ''
  const [quick, setQuick] = useUrlState<QuickFilter>('quick', 'all', oneOf(['hot', 'overdue']))
  // `mine=all` is every task, whatever the stored default says: another screen opens the board on a person with it.
  const [scope, setScopeRaw] = useUrlState<Scope>('mine', scopeDefault, (raw) => (raw === 'all' ? '' : oneOf(['1', 'author'])(raw)))
  const [query, setQuery] = useUrlState<string>('q', '')
  const knownUser = (raw: string) => (lookup.users.has(firstOf(raw)) ? firstOf(raw) : null)
  const [authorId, setAuthorId] = useUrlState<string>('author', '', knownUser)
  const [status, setStatus] = useUrlState<TaskStatus | ''>('status', '', oneOf(ENABLED_TASK_STATUSES))
  const [cancelledOnly, setCancelledOnly] = useUrlState<'1' | ''>('cancelledOnly', '', oneOf(['1']))
  const onlyCancelled = status === 'done' && cancelledOnly === '1'
  // This web-only refinement belongs to «done»; stale/conflicting links must not keep a hidden condition.
  useEffect(() => {
    if (cancelledOnly && status !== 'done') setCancelledOnly('')
  }, [status, cancelledOnly, setCancelledOnly])
  const [priority, setPriority] = useUrlState<Priority | ''>('prio', '', oneOf(PRIORITIES))
  const [due, setDue] = useUrlState<DueFilter | ''>('due', '', oneOf(DUE_FILTERS))
  const [sort, setSort] = useUrlState<TaskSort>('sort', 'urgency', oneOf(TASK_SORTS))
  // Archive period: Moscow dates of completion, YYYY-MM-DD in the address.
  const isDate = (raw: string) => isIsoDate(raw) ? raw : null
  const [closedFrom, setClosedFrom] = useUrlState<string>('from', '', isDate)
  const [closedTo, setClosedTo] = useUrlState<string>('to', '', isDate)
  const [done, setDone] = useUrlState<'1' | ''>('done', '', oneOf(['1']))
  const [category, setCategory] = useUrlState<TaskCategory | ''>('taskCategory', '', oneOf(['from_owner', 'from_colleagues', 'common']))
  const [dueFrom, setDueFrom] = useUrlState<string>('dueFrom', '', isDate)
  const [dueTo, setDueTo] = useUrlState<string>('dueTo', '', isDate)
  const [duePeriod, setDuePeriod] = useUrlState('duePeriod', 'all', parsePeriodPreset)
  const deadlinePeriod: PeriodValue = { preset: dueFrom || dueTo ? (duePeriod === 'all' ? 'custom' : duePeriod) : 'all', from: dueFrom, to: dueTo }
  const deadlineBounds = periodBounds(deadlinePeriod, lookup.today)
  useEffect(() => {
    onNavigationStateChange?.({
      q: query || null, quick: quick === 'all' ? null : quick, mine: scope || null,
      author: authorId || null, status: status || null, cancelledOnly: cancelledOnly || null,
      prio: priority || null, due: due || null, sort: sort === 'urgency' ? null : sort,
      from: closedFrom || null, to: closedTo || null, done: done || null, unread: unreadOnly || null,
      taskCategory: category || null, dueFrom: dueFrom || null, dueTo: dueTo || null,
      duePeriod: duePeriod === 'all' ? null : duePeriod,
    })
  }, [query, quick, scope, authorId, status, cancelledOnly, priority, due, sort, closedFrom, closedTo, done, unreadOnly, category, dueFrom, dueTo, duePeriod, onNavigationStateChange])
  const [draft, setDraft] = useState<FilterSheetValues | null>(null)
  const filtersOpen = draft !== null
  const [closedFromValid, setClosedFromValid] = useState(true)
  const [closedToValid, setClosedToValid] = useState(true)
  const [dateResetKey, setDateResetKey] = useState(0)
  const filterDialog = useRef<HTMLDialogElement>(null)
  useLayer(filtersOpen, () => setDraft(null))
  useEffect(() => {
    if (!filtersOpen || !filterDialog.current) return
    filterDialog.current.showModal()
    return registerOverlayRoot(filterDialog.current)
  }, [filtersOpen])
  const places = view === 'places'
  const divisions = useDivisionFilters(lookup, !places)
  const mineOnly = scope === '1'
  const authoredOnly = scope === 'author'
  const showDone = done === '1'
  // «Отделы» is a screen of its own (offices/): neither the chips nor «Фильтры», and a search of its own for each level. That
  // search stands where this one does, by «Создать задачу» (decision 02.11): PlacesTab draws it into this place of the header.
  const [searchSlot, setSearchSlot] = useState<HTMLElement | null>(null)

  const filters = useMemo<TaskFilters>(
    () => ({ ...NO_FILTERS, query, responsibleId: responsibleId || null, authorId: authorId || null, status: status || null, priority: priority || null, due: due || null, closedFrom: closedFrom || null, closedTo: closedTo || null, dueFrom: deadlineBounds.from || null, dueTo: deadlineBounds.to || null, employeeDivisionId: divisions.employeeDivisionId, taskDivisionId: divisions.taskDivisionId, taskDivisionScope: places ? null : divisions.taskDivisionScope, includeCompany: divisions.includeCompany }),
    [query, responsibleId, authorId, status, priority, due, closedFrom, closedTo, deadlineBounds.from, deadlineBounds.to, divisions.employeeDivisionId, divisions.taskDivisionId, divisions.taskDivisionScope, divisions.includeCompany, places],
  )
  const clearScope = () => {
    saveSetting(MINE_KEY, null)
    setScopeRaw('')
  }
  const setShowDone = (on: boolean) => setDone(on ? '1' : '')

  // The sidebar's unit is the same filter as the one in the panel.
  const active: TaskFilters = { ...filters, unitId }
  // Historical periods and completed tasks use the authorized archive in its all-history mode.
  // Text/chat matching stays local so a text-only server query cannot discard a chat-only match.
  const { keepTasks } = useAppActions()
  const doneSince = workspace.doneSince
  const doneShown = showsDone(view, quick, showDone, active)
  const hiddenByBoard = view === 'board' && !showDone && (active.status === 'done' || hasClosedPeriod(active))
  const historyEnabled = !places && (doneShown || !!deadlineBounds.from || !!deadlineBounds.to)
  const historyQuery = historyEnabled ? historyQueryOf(active, { viewerId: viewer.id, mineOnly: false, authoredOnly: false }) : null
  if (historyQuery) delete historyQuery.q
  const history = useTaskHistory(workspace, JSON.stringify([viewer, content]), historyQuery, keepTasks)
  // Refetch chat matches after the current workspace/history changes, including changes to old done tasks.
  const chatBoundary = useMemo(() => ({ workspace, history: history.page }), [workspace, history.page])
  const { matches: chatMatches, searching } = useChatSearch(places ? '' : query, divisions.employeeDivisionId, divisions.taskDivisionId, divisions.includeCompany, divisions.taskDivisionScope, chatBoundary)
  const historicalLookup = useMemo(() => history.page ? buildLookup(workspace, lookup.now, new Map(history.page.tasks.map(task => [task.id, task]))) : lookup, [history.page, workspace, lookup])
  // Only matching IDs may enter the rows. Family context is retained for cards and permission checks.
  const sourceRows = useMemo(() => historyEnabled
    ? history.page ? matchingHistoryRows(history.page).filter(task => (!DEMO || canViewerSee(viewer, task, historicalLookup))
      && matchesTaskListScope(viewer, task, historicalLookup)).map(task => resolveTask(task, historicalLookup)) : []
    : visible.filter(row => !isOlderDone(row.task, doneSince)),
  [historyEnabled, history.page, historicalLookup, viewer, visible, doneSince])
  const olderIds = useMemo(() => new Set(sourceRows.filter(row => isOlderDone(row.task, doneSince)).map(row => row.task.id)), [sourceRows, doneSince])
  const rows = useMemo(() => sourceRows.filter(row =>
    inTaskScope(row.task, viewer.id, taskScope)
    && (!category || taskCategory(row.task, lookup.users) === category)
    && inDuePeriod(row.task.dueDate, deadlineBounds.from, deadlineBounds.to)),
  [sourceRows, viewer.id, taskScope, category, lookup.users, deadlineBounds.from, deadlineBounds.to])

  // The whole board under the other filters: the count of «Все».
  const boardCount = useMemo(
    () => standaloneTaskRows(filterCancelledOnly(filterTasks(rows, active, lookup.today, undefined, chatMatches), onlyCancelled)).length,
    // `active` is rebuilt every render; its parts are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, filters, unitId, lookup.today, chatMatches, onlyCancelled],
  )
  const scoped = useMemo(
    () => filterCancelledOnly(filterTasks(rows, active, lookup.today, { id: viewer.id, mineOnly, authoredOnly }, chatMatches), onlyCancelled),
    // `active` is rebuilt every render; its parts are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, filters, unitId, lookup.today, viewer.id, mineOnly, authoredOnly, chatMatches, onlyCancelled],
  )
  // Rows that matched through the chat alone get the «найдено в переписке» mark.
  const chatOnly = useMemo(
    () => new Set(rows.filter((v) => matchedOnlyInChat(v, query, chatMatches)).map((v) => v.task.id)),
    [rows, query, chatMatches],
  )
  const sorted = sortTasks(
    standaloneTaskRows(scoped.filter((v) => {
      if (v.task.status === 'done' && !doneShown) return false
      if (quick === 'hot') return v.hot
      if (quick === 'overdue') return v.overdue
      return true
    })),
    sort,
  )
  // The older ones come after the list's own, as the archive gives them (the newest completion first).
  const shown =
    olderIds.size === 0
      ? sorted
      : [...sorted.filter((v) => !olderIds.has(v.task.id)), ...sorted.filter((v) => olderIds.has(v.task.id)).sort(byCompletion)]
  const attentionCount = shown.filter(row => attention.tasks.has(row.task.id)).length
  const displayed = attentionInTaskOrder(shown, sorted, attention.tasks, unreadOnly === '1')
  const bulk = useBulkSelection(view === 'list' ? displayed.map(row => row.task) : [], JSON.stringify([viewer.id, viewer.role, viewer.isAdmin, viewer.rights, content, taskScope, view, active, quick, scope, category, unitId, responsibleId, showDone, unreadOnly, deadlineBounds, divisions.employeeDivisionId, divisions.taskDivisionId, divisions.taskDivisionScope, divisions.includeCompany]))
  const windowOnly = !historyEnabled && doneSince !== undefined
  const more = null
  const archiveSearching = history.loading

  const choices = useMemo(() => {
    const people = (ids: string[]) =>
      [...new Set(ids)].map((id) => lookup.users.get(id)).filter((user): user is UserDto => user !== undefined).sort(byName)
    const available = [...visible, ...sourceRows]
    const unitIds = new Set(available.map((v) => v.unit?.id).filter((id): id is string => Boolean(id)))
    return {
      // The chosen responsible stays in the list even without a task to show (the board opened on a person who has none).
      responsibles: people([...available.flatMap(v => responsibleIdsOf(v.task)), ...(responsibleId ? [responsibleId] : [])]),
      authors: people([...available.map((v) => v.task.authorId), ...(authorId ? [authorId] : [])]),
      units: [...lookup.units.values()].filter((unit) => unitIds.has(unit.id) || unit.id === unitId),
    }
  }, [visible, sourceRows, lookup, unitId, responsibleId, authorId])

  const current = VIEWS.find((v) => v.id === view)!
  // `anchor`: the chip for the «Помощь» tours (help/anchors.test.ts finds the names in this list).
  const quickFilters: { id: Exclude<QuickFilter, 'all'>; label: string; anchor: string; count: number }[] = [
    { id: 'hot', label: 'Горит', anchor: 'tasks.hot', count: standaloneTaskRows(scoped.filter((v) => v.hot)).length },
    { id: 'overdue', label: 'Просрочено', anchor: 'tasks.overdue', count: standaloneTaskRows(scoped.filter((v) => v.overdue)).length },
  ]
  function openFilters() {
    if (draft) {
      if (!tourRunning()) closeTopLayer()
      return
    }
    setClosedFromValid(true)
    setClosedToValid(true)
    setDraft({
      division: taskDivisionSelection(divisions), responsibleId, authorId, unitId, status, cancelledOnly,
      priority, due, closedFrom, closedTo, sort, scope, quick, unreadOnly, deadlinePeriod, showDone, resetOutside: false,
    })
  }

  function editDraft(patch: Partial<FilterSheetValues>) {
    setDraft(current => current ? { ...current, ...patch } : null)
  }

  function resetDraft() {
    setDateResetKey(key => key + 1)
    setClosedFromValid(true)
    setClosedToValid(true)
    setDraft(clearedSheet)
  }

  function applyFilters(next: FilterSheetValues) {
    batchUrlWrites(() => {
      if (next.resetOutside) {
        setCategory('')
        setQuery('')
      }
      setDueFrom(next.deadlinePeriod.from)
      setDueTo(next.deadlinePeriod.to)
      setDuePeriod(next.deadlinePeriod.preset)
      setShowDone(next.showDone)
      if (scope !== next.scope || next.resetOutside) saveSetting(MINE_KEY, next.scope || null)
      setScopeRaw(next.scope)
      setQuick(next.quick)
      setUnreadOnly(next.unreadOnly)
      setAuthorId(next.authorId)
      setResponsibleId(next.responsibleId)
      onUnitChange(next.unitId)
      chooseStatus(next.status, next.cancelledOnly === '1')
      setPriority(next.priority)
      setDue(next.due)
      setClosedFrom(next.closedFrom)
      setClosedTo(next.closedTo)
      setSort(next.sort)
      if (next.resetOutside || next.division !== taskDivisionSelection(divisions)) divisions.setTaskSelection(next.division)
    })
    setDraft(null)
  }

  function chooseStatus(next: TaskStatus | '', cancelled = false) {
    setStatus(next)
    setCancelledOnly(next === 'done' && cancelled ? '1' : '')
  }

  function filterByBadge(filter: TaskBadgeFilter) {
    if (filter.kind === 'priority') setPriority(filter.value)
    else if (filter.kind === 'status') chooseStatus(filter.value, filter.cancelled)
    else divisions.setTaskSelection(filter.value)
  }

  const activeChips: { id: string; label: string; clear: () => void }[] = []
  if (category) activeChips.push({ id: 'category', label: TASK_CATEGORIES.find(item => item.id === category)!.label, clear: () => setCategory('') })
  if (deadlineBounds.from || deadlineBounds.to) activeChips.push({ id: 'deadline', label: `Период: ${formatDate(deadlineBounds.from) || '…'} — ${formatDate(deadlineBounds.to) || '…'}`, clear: () => { setDueFrom(''); setDueTo(''); setDuePeriod('all') } })
  if (unreadOnly) activeChips.push({ id: 'attention', label: 'С новыми событиями', clear: () => setUnreadOnly('') })
  if (scope) activeChips.push({ id: 'scope', label: mineOnly ? 'Мои задачи' : 'Поставленные мной', clear: clearScope })
  // Both hot controls may be present in an old/shared URL. One visible chip clears both sources.
  const jointHot = quick === 'hot' && priority === 'hot'
  if (quick !== 'all') activeChips.push({
    id: 'quick', label: quick === 'hot' ? 'Горит' : 'Просрочено',
    clear: () => { setQuick('all'); if (jointHot) setPriority('') },
  })
  if (query.trim()) activeChips.push({ id: 'query', label: `Поиск: ${query.trim()}`, clear: () => setQuery('') })
  if (showDone) activeChips.push({ id: 'done', label: 'Показывать завершённые', clear: () => setShowDone(false) })
  const divisionChoice = taskDivisionSelection(divisions)
  if (divisionChoice) activeChips.push({
    id: 'division',
    label: `Подразделение: ${divisionChoice === 'company' ? 'Общие' : divisionChoice === 'unspecified' ? 'Не указано' : lookup.divisions.get(divisionChoice)?.name ?? divisionChoice}`,
    clear: () => divisions.setTaskSelection(null),
  })
  if (priority && !jointHot) activeChips.push({ id: 'priority', label: `Приоритет: ${PRIORITY_LABELS[priority]}`, clear: () => setPriority('') })
  if (status) activeChips.push({ id: 'status', label: `Статус: ${onlyCancelled ? 'Отменена' : TASK_STATUS_LABELS[status]}`, clear: () => chooseStatus('') })
  if (responsibleId) activeChips.push({ id: 'responsible', label: `Ответственный: ${lookup.users.has(responsibleId) ? fullName(lookup.users.get(responsibleId)!) : responsibleId}`, clear: () => setResponsibleId('') })
  if (authorId) activeChips.push({ id: 'author', label: `Постановщик: ${lookup.users.has(authorId) ? fullName(lookup.users.get(authorId)!) : authorId}`, clear: () => setAuthorId('') })
  if (unitId) activeChips.push({ id: 'unit', label: `Отдел: ${lookup.units.get(unitId)?.name ?? unitId}`, clear: () => onUnitChange(null) })
  if (due) activeChips.push({ id: 'due', label: `Срок: ${DUE_FILTER_LABELS[due]}`, clear: () => setDue('') })
  if (closedFrom || closedTo) activeChips.push({ id: 'closed', label: `Закрыта: ${formatDate(closedFrom) || '…'} — ${formatDate(closedTo) || '…'}`, clear: () => { setClosedFrom(''); setClosedTo('') } })
  if (sort !== 'urgency') activeChips.push({ id: 'sort', label: `Порядок: ${TASK_SORT_LABELS[sort]}`, clear: () => setSort('urgency') })
  const activeCount = activeChips.length

  function toggleUnread() {
    setUnreadOnly(unreadOnly ? '' : '1')
  }

  const categories = taskScope === 'tasks' && (
    <div className="segmented tasks-navigation-categories" role="group" aria-label="Категории задач">
      {TASK_CATEGORIES.map(item => <button key={item.id} type="button" className={category === item.id ? 'is-active' : undefined} aria-pressed={category === item.id} onClick={() => setCategory(category === item.id ? '' : item.id)}>{item.label}</button>)}
    </div>
  )
  const attentionShortcut = attentionCount > 0 && (
    <button type="button" className="link-button tasks-attention-shortcut" aria-pressed={unreadOnly === '1'} onClick={toggleUnread}>
      {attentionCount} {plural(attentionCount, ['задача', 'задачи', 'задач'])} с новыми событиями
    </button>
  )

  function create() {
    if (DEMO) window.alert('В тестовой версии задачи не создаются — это доступно в рабочей версии.')
    else onCreate()
  }

  const createButton = <button type="button" className="btn btn-primary tasks-create-button" data-help="nav.create-task" aria-label="Создать задачу" onClick={create}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
    <span>Создать задачу</span>
  </button>

  return (
    <>
      <header className={places ? 'page-head' : 'page-head tasks-navigation-head'}>
        <div className="page-head-title">
          <span className="mono-label with-checker">{places ? `Task manager · ${fullName(viewer)}` : taskScope === 'my' ? 'Личное планирование' : 'Все доступные задачи'}</span>
          <h1>
            {places ? <>{current.title[0]} <span className="marker">{current.title[1]}</span></> : <span className="marker">{taskScope === 'my' ? 'Мои задачи' : 'Задачи'}</span>}
          </h1>
        </div>
        {places && <div className="page-head-actions">
          {DEMO && <ViewerSwitch users={workspace.users} viewerId={viewer.id} onChange={onViewerChange} />}
          <div className="search-slot" ref={setSearchSlot} />
          {createButton}
        </div>}
        {!places && !phone && <div className="tasks-navigation-options">
          {attentionShortcut}
          {categories}
        </div>}
      </header>

      {!places && divisions.notice && <p className="muted" role="status">{divisions.notice}</p>}
      {!places && <div className="tasks-navigation">
        <div className="tasks-navigation-search">
          <label className="search" data-help="tasks.search">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
            <input type="search" placeholder="Поиск задач" aria-label="Найти задачу по названию, описанию, переписке или ответственному" value={query} onChange={event => setQuery(event.target.value)} />
            {searching && shown.length > 0 && <span className="search-pending" role="status">ищу в переписке…</span>}
          </label>
          <button type="button" className={`chip toolbar-filters${activeCount > 0 ? ' is-active' : ''}`} data-help="nav.filters" aria-label={activeCount ? `Фильтры задач, активных: ${activeCount}` : 'Фильтры задач'} aria-expanded={filtersOpen} aria-haspopup="dialog" aria-controls={filtersOpen ? 'task-filters' : undefined} onClick={openFilters}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16l-6 7v5l-4 2v-7z"/></svg>
            {activeCount > 0 && <span className="mono">{activeCount}</span>}
          </button>
          {createButton}
        </div>
        {DEMO && <ViewerSwitch users={workspace.users} viewerId={viewer.id} onChange={onViewerChange} />}
        <div className="tasks-navigation-controls">
          <div className="segmented tasks-navigation-views" role="group" aria-label="Вид" data-help="tasks.views">
            {VIEWS.filter(item => item.id !== 'places').reverse().map(item => (
              <button key={item.id} type="button" className={view === item.id ? 'is-active' : undefined} aria-pressed={view === item.id} data-help={item.anchor} onClick={() => setView(item.id)}>{item.label}</button>
            ))}
          </div>
        </div>
        <div className="tasks-navigation-summary">
          <span className="muted" role="status">{`${plural(displayed.length, ['Найдена', 'Найдено', 'Найдено'])} ${displayed.length} ${plural(displayed.length, ['задача', 'задачи', 'задач'])}`}</span>
          <details className="tasks-count-note">
            <summary aria-label="Что входит в счётчики" title="О счётчиках"><span aria-hidden="true">ⓘ</span></summary>
            <div className="card">
              <p><strong>В меню.</strong> «Задачи» и «Мои задачи» считают задачи, ожидающие принятия или находящиеся в работе. «Проверка» считает задачи, по которым ждут вашего решения.</p>
              <p><strong>Найдено.</strong> Это число строк с текущим поиском и фильтрами. В список могут входить задачи на проверке, завершённые и архивные.</p>
              <p><strong>Все в фильтрах.</strong> Число задач в загруженном наборе с остальными фильтрами. Оно зависит от показа завершённых и периода архива.</p>
            </div>
          </details>
        </div>
        {phone && categories}
        {hiddenByBoard && <button type="button" className="link-button tasks-board-hint" onClick={openFilters}>Включите «Показывать завершённые» в фильтрах</button>}
      </div>}

      {!places && activeChips.length > 0 && (
        <div className="task-active-filters" aria-label="Активные фильтры">
          {activeChips.map(chip => (
            <button key={chip.id} type="button" className="chip task-active-chip" data-filter={chip.id} aria-label={`Убрать фильтр ${chip.label}`} onClick={chip.clear}>
              <span>{chip.label}</span><span aria-hidden="true">×</span>
            </button>
          ))}
          <button type="button" className="btn btn-secondary" onClick={() => applyFilters(clearedSheet)}>Сбросить всё</button>
        </div>
      )}

      {!places && draft && createPortal(
        <dialog ref={filterDialog} className="navigation-sheet-dialog" aria-label="Все фильтры" onCancel={event => { event.preventDefault(); event.stopPropagation(); if (event.target === event.currentTarget) closeTopLayer() }} onClose={event => event.stopPropagation()} onClick={event => { if (event.target === event.currentTarget) { event.stopPropagation(); closeTopLayer() } }}>
        <section id="task-filters" className="navigation-sheet tasks-filter-sheet" aria-label="Все фильтры" data-help="tasks.filters"><header className="navigation-sheet-head"><h2>Все фильтры</h2><button type="button" aria-label="Закрыть фильтры" onClick={() => closeTopLayer()}>×</button></header><div className="navigation-sheet-body tasks-filter-fields">
          <Select label="Подразделение" value={draft.division} onChange={division => editDraft({ division })} options={[["company", "Общие"], ["unspecified", "Не указано"], ...[...lookup.divisions.values()].map((division): [string, string] => [division.id, division.name])]} />
          <Select label="Ответственный" value={draft.responsibleId} onChange={id => editDraft({ responsibleId: id ?? '' })} options={choices.responsibles.map((u) => [u.id, fullName(u)])} />
          <Select label="Постановщик" value={draft.authorId} onChange={id => editDraft({ authorId: id ?? '' })} options={choices.authors.map((u) => [u.id, fullName(u)])} />
          <div data-help="menu.units"><Select label="Отдел" value={draft.unitId} onChange={unitId => editDraft({ unitId })} options={choices.units.map((u) => [u.id, u.name])} /></div>
          <Select
            label="Статус"
            value={draft.status}
            onChange={id => editDraft({ status: (id ?? '') as TaskStatus | '', cancelledOnly: '' })}
            options={ENABLED_TASK_STATUSES.map((s) => [s, TASK_STATUS_LABELS[s]])}
          />
          <Select
            label="Приоритет"
            value={draft.priority}
            onChange={id => editDraft({ priority: (id ?? '') as Priority | '' })}
            options={PRIORITIES.map((p) => [p, PRIORITY_LABELS[p]])}
          />
          <Select label="Срок" value={draft.due} onChange={id => editDraft({ due: (id ?? '') as DueFilter | '' })} options={DUE_FILTERS.map((d) => [d, DUE_FILTER_LABELS[d]])} />
          <fieldset className="field closed-period">
            <legend className="field-label">Закрыта</legend>
            <div className="closed-period-row">
              <DateInput resetKey={dateResetKey} label="Закрыта с" value={draft.closedFrom} max={draft.closedTo} onValidityChange={setClosedFromValid} onChange={closedFrom => editDraft({ closedFrom })} /><DateInput resetKey={dateResetKey} label="Закрыта по" value={draft.closedTo} min={draft.closedFrom} onValidityChange={setClosedToValid} onChange={closedTo => editDraft({ closedTo })} />
              {(draft.closedFrom || draft.closedTo) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm closed-period-clear"
                  aria-label="Очистить период закрытия"
                  onClick={() => {
                    setDateResetKey(key => key + 1)
                    editDraft({ closedFrom: '', closedTo: '' })
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </fieldset>
          <div className="tasks-filter-deadline field">
            <span className="field-label">Период выполнения</span>
            <PeriodControl groupPresets value={draft.deadlinePeriod} today={lookup.today} label="Период выполнения" description="По сроку выполнения задачи." onChange={deadlinePeriod => editDraft({ deadlinePeriod })} />
          </div>
          <label className="tasks-navigation-done" data-help="tasks.show-done">
            <input type="checkbox" checked={draft.showDone} onChange={event => editDraft({ showDone: event.target.checked })} />
            Показывать завершённые
          </label>
          <label className="field">
            <span className="field-label">Сортировка</span>
            <select className="input" value={draft.sort} onChange={e => editDraft({ sort: e.target.value as TaskSort })}>
              {TASK_SORTS.map((s) => (
                <option key={s} value={s}>
                  {TASK_SORT_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="tasks-filter-extra">
            <legend className="field-label">Быстрые фильтры</legend>
            <button type="button" className={!draft.scope && draft.quick === 'all' ? 'chip is-active' : 'chip'} onClick={() => editDraft({ scope: '', quick: 'all' })}>Все <span className="mono">{boardCount}</span></button>
            <button type="button" className={draft.scope === '1' ? 'chip is-active' : 'chip'} aria-pressed={draft.scope === '1'} data-help="tasks.my" onClick={() => editDraft({ scope: draft.scope === '1' ? '' : '1' })}>Мои задачи</button><button type="button" className={draft.scope === 'author' ? 'chip is-active' : 'chip'} aria-pressed={draft.scope === 'author'} data-help="tasks.authored" onClick={() => editDraft({ scope: draft.scope === 'author' ? '' : 'author' })}>Поставленные мной</button>
            <button type="button" className="chip" data-testid="review-chip" onClick={() => { setDraft(null); onReview() }}>На проверке <span className="mono" data-testid="chip-count">{reviewCount}</span></button>
            {quickFilters.map(item => <button key={item.id} type="button" className={draft.quick === item.id ? 'chip is-active' : 'chip'} aria-pressed={draft.quick === item.id} data-help={item.anchor} onClick={() => editDraft({ quick: draft.quick === item.id ? 'all' : item.id })}>{item.label} <span className="mono">{item.count}</span></button>)}<button type="button" className={draft.unreadOnly ? 'chip attention-filter is-active' : 'chip attention-filter'} aria-pressed={!!draft.unreadOnly} onClick={() => editDraft({ unreadOnly: draft.unreadOnly ? '' : '1' })}>● С новыми событиями <span className="mono">{attentionCount}</span></button>
          </fieldset></div><footer className="navigation-sheet-footer"><button type="button" className="btn btn-secondary" onClick={resetDraft}>Сбросить</button><button type="button" className="btn btn-primary" disabled={!closedFromValid || !closedToValid} onClick={() => applyFilters(draft)}>Применить</button></footer>
        </section></dialog>, document.body,
      )}

      {!places && attention.error != null && <div className="attention-load-note"><p>Не удалось обновить новые события.</p><ErrorNote error={attention.error} /><button type="button" className="link-button" disabled={attention.loading} onClick={() => void attention.refresh()}>Повторить</button></div>}
      {view === 'list' && <BulkTaskActions key={bulk.context} bulk={bulk} viewer={viewer} />}
      {places ? (
        <PlacesTab workspace={workspace} lookup={lookup} viewer={viewer} searchSlot={searchSlot} />
      ) : history.error != null ? (
        <div className="attention-load-note"><ErrorNote error={history.error} /><button type="button" className="link-button" onClick={history.retry}>Повторить загрузку</button></div>
      ) : (searching || archiveSearching) && shown.length === 0 ? (
        // The chat answer or the archive may still add rows: no «Под фильтр не попала…» or empty columns meanwhile.
        <p className="card list-empty" role="status">
          {searching ? 'Ищу в переписке…' : 'Загружаем задачи…'}
        </p>
      ) : view === 'board' ? (
        <BoardView
          views={displayed}
          discussion={discussion}
          attention={attention.tasks}
          lookup={lookup}
          onOpen={onOpen}
          onFilter={filterByBadge}
          chatOnly={chatOnly}
          finished={showDone ? { windowOnly, more } : undefined}
        />
      ) : (
        <ListView
          units={workspace.units}
          views={displayed}
          discussion={discussion}
          attention={attention.tasks}
          lookup={lookup}
          onOpen={onOpen}
          onFilter={filterByBadge}
          chatOnly={chatOnly}
          finished={doneShown ? { windowOnly, more } : undefined}
          selection={bulk.selection}
          onToggleUnread={toggleUnread}
          unreadOnly={!!unreadOnly}
        />
      )}
    </>
  )
}

const CHAT_SEARCH_MIN = 2
const CHAT_SEARCH_DELAY_MS = 200

/**
 * Ids of tasks whose chat has the query's words: asked 200 ms after typing stops, never in the demo; stale
 * answers are dropped. `searching` while the answer for the current query is not in yet.
 */
function useChatSearch(query: string, employeeDivisionId: string | null, taskDivisionId: string | null, includeCompany: boolean, taskDivisionScope: 'company' | 'unspecified' | null, boundary: object): { matches: ReadonlySet<string> | undefined; searching: boolean } {
  const content = useContentGeneration()
  const session = sessionRevision()
  const q = query.trim()
  const values = JSON.stringify([q, employeeDivisionId, taskDivisionId, includeCompany, taskDivisionScope, content, session])
  const searchKey = useMemo(() => ({ values, boundary }), [values, boundary])
  // `ids: null`: the search failed for this query.
  const [found, setFound] = useState<{ q: object; ids: ReadonlySet<string> | null } | null>(null)
  useEffect(() => {
    if (DEMO || q.length < CHAT_SEARCH_MIN) return
    let stale = false
    const timer = setTimeout(() => {
    taskExtrasApi.search(q, { employeeDivisionId: employeeDivisionId ?? undefined, taskDivisionId: taskDivisionId ?? undefined, taskDivisionScope: taskDivisionScope ?? undefined, includeCompany }).then(
        (response) => {
          if (!stale && content === contentGeneration() && session === sessionRevision()) setFound({ q: searchKey, ids: new Set(response.taskIds) })
        },
        () => {
          // Search in chats is a bonus: on an error the title/description match still works.
          if (!stale && content === contentGeneration() && session === sessionRevision()) setFound({ q: searchKey, ids: null })
        },
      )
    }, CHAT_SEARCH_DELAY_MS)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [q, employeeDivisionId, taskDivisionId, includeCompany, taskDivisionScope, searchKey, content, session])
  const asked = !DEMO && q.length >= CHAT_SEARCH_MIN
  const answered = found?.q === searchKey
  return { matches: asked && answered ? (found.ids ?? undefined) : undefined, searching: asked && !answered }
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: string | null
  onChange: (value: string | null) => void
  options: [string, string][]
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <select className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Все</option>
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}

/** Demo-only: look at the board through someone else's eyes; visibility follows canSee. */
function ViewerSwitch({ users, viewerId, onChange }: { users: UserDto[]; viewerId: string; onChange: (id: string) => void }) {
  return (
    <label className="viewer">
      <span className="mono-label">Демо · Смотреть как</span>
      <select value={viewerId} onChange={(e) => onChange(e.target.value)}>
        {users.map((user) => (
          <option key={user.id} value={user.id}>
            {user.role === 'owner' ? 'Собственник' : fullName(user)}
          </option>
        ))}
      </select>
    </label>
  )
}
