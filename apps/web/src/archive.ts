import { hasClosedPeriod, moscowParts, type Task, type TaskArchivePage, type TaskArchiveQuery, type TaskFilters, type TaskHistoryQuery, type TaskHistoryPage } from '@task-manager/shared/model'

// The older finished tasks of the list («Долг» 16). The workspace holds the open tasks and those done in the last days (its
// `doneSince` is where that starts); the board's search, «Закрыта с … по …», «Статус = Завершена» and «Показать ещё» reach past it
// to GET /api/tasks/archive, page after page. Here is what the screen decides about it, apart from React.

/** Who is looking and which of their chips narrow the board: «Мои задачи» and «Поставленные мной» are filters of the archive too. */
export interface ArchiveScope {
  viewerId: string
  mineOnly: boolean
  authoredOnly: boolean
}

/** The board requires the checkbox. List searches by completion status/date still open the archive. */
export function showsDone(view: 'places' | 'board' | 'list', quick: 'all' | 'hot' | 'overdue', showDone: boolean, filters: TaskFilters): boolean {
  if (view === 'places' || quick !== 'all') return false
  if (filters.status !== null && filters.status !== 'done') return false
  return showDone || (view === 'list' && (filters.status === 'done' || hasClosedPeriod(filters)))
}

/**
 * A done task from before the window. The workspace may hold one all the same, for an open subtask that hangs on it; the list does
 * not show it among «Завершённые за 30 дней» — the archive gives it at its place among the older ones.
 */
export const isOlderDone = (task: Pick<Task, 'status' | 'completedAt'>, doneSince: string | undefined): boolean =>
  doneSince !== undefined && task.status === 'done' && task.completedAt !== null && Date.parse(task.completedAt) < Date.parse(doneSince)

/** The Moscow day the window starts on (YYYY-MM-DD), from the workspace's `doneSince`. */
export const windowDay = (doneSince: string): string => moscowParts(new Date(doneSince)).date

/** What the archive is asked, from the board's filters: the ones the server knows (TaskArchiveQuery). */
export function archiveQueryOf(filters: TaskFilters, scope: ArchiveScope): Partial<TaskArchiveQuery> {
  const query: Partial<TaskArchiveQuery> = {}
  const q = filters.query.trim()
  if (q) query.q = q
  if (filters.closedFrom) query.from = filters.closedFrom
  if (filters.closedTo) query.to = filters.closedTo
  const responsibleId = filters.responsibleId ?? (scope.mineOnly ? scope.viewerId : null)
  if (responsibleId) query.responsibleId = responsibleId
  const authorId = filters.authorId ?? (scope.authoredOnly ? scope.viewerId : null)
  if (authorId) query.authorId = authorId
  if (filters.unitId) query.unitId = filters.unitId
  if (filters.priority) query.priority = filters.priority
  if (filters.employeeDivisionId) query.employeeDivisionId = filters.employeeDivisionId
  if (filters.taskDivisionId) query.taskDivisionId = filters.taskDivisionId
  if (filters.taskDivisionScope) query.taskDivisionScope = filters.taskDivisionScope
  if (filters.taskDivisionId && filters.includeCompany) query.includeCompany = true
  return query
}

export interface ArchivePlan {
  query: Partial<TaskArchiveQuery>
  /** The first page is asked for without a tap: a search, «Статус = Завершена» or a closing period. Otherwise it waits for «Показать ещё». */
  auto: boolean
}

/**
 * Whether the screen has something to ask of the archive, and what. Nothing without a window (`doneSince`: the demo, an older
 * server), nothing while the finished tasks are not on screen, and nothing for a closing period that starts inside the window:
 * every task it can match is in the list already.
 */
export function archivePlan(doneSince: string | undefined, doneShown: boolean, filters: TaskFilters, scope: ArchiveScope): ArchivePlan | null {
  if (doneSince === undefined || !doneShown) return null
  if (filters.closedFrom !== null && filters.closedFrom >= windowDay(doneSince)) return null
  const reaches = filters.query.trim() !== '' || filters.status === 'done' || hasClosedPeriod(filters)
  return { query: archiveQueryOf(filters, scope), auto: reaches }
}

/** The pages loaded so far for one query. */
export interface ArchiveFeed {
  /** The query the pages belong to; another query starts over. */
  key: string
  /** Their top-level tasks, in the order the server gave them (newest completion first). */
  tasks: Task[]
  /** Where the next page starts: undefined before the first one (the window's own border, `doneSince`), null after the last. */
  next: string | null | undefined
}

export const feedKey = (query: Partial<TaskArchiveQuery>): string => JSON.stringify(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))

export const emptyFeed = (key: string): ArchiveFeed => ({ key, tasks: [], next: undefined })

/** More pages can come: not asked yet, or the last one named a next. */
export const hasMorePages = (feed: ArchiveFeed): boolean => feed.next !== null

/** The feed with a page added: its top-level tasks (the subtasks go to the extra tasks, not to the rows), none twice. */
export function withPage(feed: ArchiveFeed, page: TaskArchivePage): ArchiveFeed {
  const have = new Set(feed.tasks.map((task) => task.id))
  const fresh = page.tasks.filter((task) => task.parentId === null && !have.has(task.id))
  return { ...feed, tasks: [...feed.tasks, ...fresh], next: page.next }
}

/** Asks for the page after the ones the feed has; the same feed when there is none. */
export async function loadNextPage(
  feed: ArchiveFeed,
  doneSince: string,
  query: Partial<TaskArchiveQuery>,
  load: (query: Partial<TaskArchiveQuery>) => Promise<TaskArchivePage>,
): Promise<{ feed: ArchiveFeed; page: TaskArchivePage | null }> {
  if (!hasMorePages(feed)) return { feed, page: null }
  const page = await load({ ...query, before: feed.next ?? doneSince })
  return { feed: withPage(feed, page), page }
}

/**
 * The top-level tasks to show besides the list's own: pages of the archive, then matches of the chat search that the list did not
 * have (loaded by id). None twice, none that the list has.
 */
export function olderTasks(own: ReadonlySet<string>, ...lists: readonly (readonly Task[])[]): Task[] {
  const seen = new Set(own)
  const result: Task[] = []
  for (const task of lists.flat()) {
    if (task.parentId !== null || seen.has(task.id)) continue
    seen.add(task.id)
    result.push(task)
  }
  return result
}

/** Newest completion first, the id breaking a tie — the order of the archive's pages. */
export const byCompletion = (a: { task: Pick<Task, 'id' | 'completedAt'> }, b: { task: Pick<Task, 'id' | 'completedAt'> }): number =>
  (b.task.completedAt ?? '').localeCompare(a.task.completedAt ?? '') || b.task.id.localeCompare(a.task.id)

/** The matches of the chat search that the screen does not know yet: they come by id. */
export function unknownMatches(matches: ReadonlySet<string> | undefined, known: (id: string) => boolean): string[] {
  return matches ? [...matches].filter((id) => !known(id)) : []
}

export interface HistorySnapshot extends TaskHistoryPage {
  loading: boolean
  error: unknown | null
}
const emptyHistory = (): HistorySnapshot => ({ tasks: [], matchingIds: [], next: null, complete: false, loading: false, error: null })

/** The same archive source, with explicit scope invalidation for workspace/access/session changes.
 * The caller must invalidate synchronously when its workspace or privacy boundary changes.
 * No independent visibility decisions or persistent personal cache live here.
 */
export class HistoryLoader {
  private value = emptyHistory()
  private boundary = ''
  private queryKey = ''
  private generation = 0
  private controller: AbortController | undefined
  private disposed = false
  private listeners = new Set<() => void>()
  constructor(private readonly read: (query: Partial<TaskHistoryQuery>, signal?: AbortSignal) => Promise<TaskHistoryPage>) {}
  snapshot = (): HistorySnapshot => this.value
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish(value: HistorySnapshot): void { this.value = value; for (const listener of this.listeners) listener() }
  invalidate(scopeKey: string): void {
    this.boundary = scopeKey
    this.generation++
    this.controller?.abort()
    this.controller = undefined
    this.queryKey = ''
    this.publish(emptyHistory())
  }
  async load(query: Partial<TaskHistoryQuery>): Promise<void> {
    if (this.disposed) throw new Error('History loader disposed')
    const { before: _before, ...filters } = query
    const key = JSON.stringify(Object.entries(filters).sort(([a], [b]) => a.localeCompare(b)))
    if (key !== this.queryKey) { this.invalidate(this.boundary); this.queryKey = key }
    if (this.value.loading || this.value.complete) return
    const revision = this.generation
    const controller = new AbortController()
    this.controller = controller
    this.publish({ ...this.value, loading: true, error: null })
    try {
      const page = await this.read({ ...filters, scope: 'all', ...(this.value.next ? { before: this.value.next } : {}) }, controller.signal)
      if (this.disposed || revision !== this.generation || controller.signal.aborted) return
      const tasks = new Map(this.value.tasks.map((task) => [task.id, task]))
      for (const task of page.tasks) tasks.set(task.id, task)
      this.publish({ ...page, tasks: [...tasks.values()], matchingIds: [...new Set([...this.value.matchingIds, ...page.matchingIds])], loading: false, error: null })
    } catch (error) {
      if (this.disposed || revision !== this.generation || controller.signal.aborted) return
      // Failed authorization/network is an error, never a successful complete empty page.
      this.publish({ ...emptyHistory(), error })
      throw error
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
  }
  dispose(): void { this.invalidate(''); this.disposed = true; this.listeners.clear() }
}

export function historyQueryOf(filters: TaskFilters, scope: ArchiveScope): Partial<TaskHistoryQuery> {
  return {
    ...archiveQueryOf(filters, scope), scope: 'all',
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.dueFrom ? { dueFrom: filters.dueFrom } : {}), ...(filters.dueTo ? { dueTo: filters.dueTo } : {}),
  }
}
