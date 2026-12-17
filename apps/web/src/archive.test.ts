import { describe, expect, it, vi } from 'vitest'
import { NO_FILTERS, type Task, type TaskArchivePage, type TaskArchiveQuery, type TaskFilters } from '@task-manager/shared/model'
import {
  HistoryLoader,
  archivePlan,
  archiveQueryOf,
  byCompletion,
  emptyFeed,
  feedKey,
  hasMorePages,
  isOlderDone,
  loadNextPage,
  olderTasks,
  showsDone,
  unknownMatches,
  windowDay,
  withPage,
  type ArchiveFeed,
  type ArchiveScope,
} from './archive'

// 6 October 2026, 00:00 in Moscow: the window of 4 November.
const DONE_SINCE = '2026-10-05T21:00:00.000Z'
const scope: ArchiveScope = { viewerId: 'me', mineOnly: false, authoredOnly: false }
const filters = (over: Partial<TaskFilters> = {}): TaskFilters => ({ ...NO_FILTERS, ...over })
// Only what these functions look at: the id, the parent and the completion.
const task = (id: string, completedAt: string | null = null, parentId: string | null = null) => ({ id, parentId, completedAt }) as Task

describe('when the finished tasks are on screen', () => {
  it('does not open the board archive without the checkbox, even with a list filter in the URL', () => {
    for (const f of [filters(), filters({ status: 'done' }), filters({ closedFrom: '2026-09-01' }), filters({ closedTo: '2026-09-30' })]) {
      expect(showsDone('board', 'all', false, f)).toBe(false)
      expect(showsDone('board', 'all', true, f)).toBe(true)
    }
    expect(showsDone('board', 'all', true, filters({ status: 'review' }))).toBe(false)
  })

  it('the list also accepts a closing status or a closing period', () => {
    expect(showsDone('list', 'all', false, filters())).toBe(false)
    expect(showsDone('list', 'all', true, filters())).toBe(true)
    expect(showsDone('list', 'all', false, filters({ status: 'done' }))).toBe(true)
    expect(showsDone('list', 'all', false, filters({ closedFrom: '2026-09-01' }))).toBe(true)
    expect(showsDone('list', 'all', false, filters({ closedTo: '2026-09-30' }))).toBe(true)
  })

  it('no screen with «Горит» or «Просрочено» on, a status that is not «Завершена», or «Отделы» has them', () => {
    expect(showsDone('board', 'hot', false, filters())).toBe(false)
    expect(showsDone('list', 'overdue', true, filters())).toBe(false)
    expect(showsDone('board', 'all', false, filters({ status: 'in_progress' }))).toBe(false)
    expect(showsDone('list', 'all', true, filters({ status: 'new' }))).toBe(false)
    expect(showsDone('places', 'all', true, filters({ status: 'done' }))).toBe(false)
  })
})

describe('what the archive is asked', () => {
  it('has the filters the server knows, and leaves the empty ones out', () => {
    expect(archiveQueryOf(filters(), scope)).toEqual({})
    expect(
      archiveQueryOf(
        filters({ query: ' отчёт ', closedFrom: '2026-09-01', closedTo: '2026-09-30', responsibleId: 'r', authorId: 'a', unitId: 'u', priority: 'high' }),
        scope,
      ),
    ).toEqual({ q: 'отчёт', from: '2026-09-01', to: '2026-09-30', responsibleId: 'r', authorId: 'a', unitId: 'u', priority: 'high' })
    // A blank search is none.
    expect(archiveQueryOf(filters({ query: '   ' }), scope)).toEqual({})
  })

  it('«Мои задачи» and «Поставленные мной» narrow it to the viewer, a person chosen in the filters comes first', () => {
    expect(archiveQueryOf(filters(), { ...scope, mineOnly: true })).toEqual({ responsibleId: 'me' })
    expect(archiveQueryOf(filters(), { ...scope, authoredOnly: true })).toEqual({ authorId: 'me' })
    expect(archiveQueryOf(filters({ responsibleId: 'other' }), { ...scope, mineOnly: true })).toEqual({ responsibleId: 'other' })
  })

  it('names the same query the same way whatever the order of its keys', () => {
    expect(feedKey({ q: 'a', from: '2026-09-01' })).toBe(feedKey({ from: '2026-09-01', q: 'a' }))
    expect(feedKey({ q: 'a' })).not.toBe(feedKey({ q: 'b' }))
  })
})

describe('whether the screen asks the archive at all', () => {
  const plan = (over: Partial<TaskFilters> = {}, shown = true) => archivePlan(DONE_SINCE, shown, filters(over), scope)

  it('does not without a window (the demo, a server before the window) or while the finished tasks are not on screen', () => {
    expect(archivePlan(undefined, true, filters({ query: 'отчёт' }), scope)).toBeNull()
    expect(plan({ query: 'отчёт' }, false)).toBeNull()
  })

  it('waits for «Показать ещё» when nothing but the chip asks for the finished ones', () => {
    expect(plan()).toEqual({ query: {}, auto: false })
  })

  it('asks by itself for a search, «Статус = Завершена» and a period that reaches before the window', () => {
    expect(plan({ query: 'ворота' })).toEqual({ query: { q: 'ворота' }, auto: true })
    expect(plan({ status: 'done' })).toEqual({ query: {}, auto: true })
    expect(plan({ closedFrom: '2026-09-01', closedTo: '2026-09-30' })).toMatchObject({ auto: true })
    // Open at the beginning: it reaches back as far as there are tasks.
    expect(plan({ closedTo: '2026-09-30' })).toMatchObject({ auto: true })
    expect(plan({ closedFrom: '2026-10-05' })).toMatchObject({ auto: true })
  })

  it('does not for a period that starts inside the window: every task it can match is in the list', () => {
    // The window starts on 6 October (Moscow).
    expect(windowDay(DONE_SINCE)).toBe('2026-10-06')
    expect(plan({ closedFrom: '2026-10-06' })).toBeNull()
    expect(plan({ closedFrom: '2026-10-20', closedTo: '2026-10-25' })).toBeNull()
  })
})

describe('a done task from before the window', () => {
  const done = (completedAt: string | null) => ({ status: 'done' as const, completedAt })

  it('is older than the border, the border itself and anything later is the window’s', () => {
    expect(isOlderDone(done('2026-07-05T10:00:00.000Z'), DONE_SINCE)).toBe(true)
    expect(isOlderDone(done('2026-10-05T20:59:59.999Z'), DONE_SINCE)).toBe(true)
    expect(isOlderDone(done(DONE_SINCE), DONE_SINCE)).toBe(false)
    expect(isOlderDone(done('2026-11-03T10:00:00.000Z'), DONE_SINCE)).toBe(false)
  })

  it('is never an open task, and never anything without a window', () => {
    expect(isOlderDone({ status: 'in_progress', completedAt: null }, DONE_SINCE)).toBe(false)
    expect(isOlderDone(done('2026-07-05T10:00:00.000Z'), undefined)).toBe(false)
    expect(isOlderDone(done(null), DONE_SINCE)).toBe(false)
  })
})

describe('the pages of the archive', () => {
  const page = (ids: string[], next: string | null, subtasks: Task[] = []): TaskArchivePage => ({
    tasks: [...ids.map((id) => task(id, '2026-09-01T00:00:00.000Z')), ...subtasks],
    next,
  })

  it('adds the top-level tasks of a page, none twice, and takes its next', () => {
    const first = withPage(emptyFeed('k'), page(['a', 'b'], 'cursor-1', [task('s', null, 'a')]))
    expect(first.tasks.map((t) => t.id)).toEqual(['a', 'b'])
    expect(first.next).toBe('cursor-1')
    const second = withPage(first, page(['b', 'c'], null))
    expect(second.tasks.map((t) => t.id)).toEqual(['a', 'b', 'c'])
    expect(second.next).toBeNull()
  })

  it('has more pages until one says it is the last', () => {
    expect(hasMorePages(emptyFeed('k'))).toBe(true)
    expect(hasMorePages({ ...emptyFeed('k'), next: 'x' })).toBe(true)
    expect(hasMorePages({ ...emptyFeed('k'), next: null })).toBe(false)
  })

  it('starts at the border of the window, goes on from each next, and stops after the last', async () => {
    const pages = [page(['a', 'b'], 'c1'), page(['c', 'd'], 'c2'), page(['e'], null)]
    const asked: Partial<TaskArchiveQuery>[] = []
    const load = vi.fn(async (query: Partial<TaskArchiveQuery>) => {
      asked.push(query)
      return pages[asked.length - 1]!
    })
    let feed: ArchiveFeed = emptyFeed('k')
    for (let i = 0; i < 3; i += 1) feed = (await loadNextPage(feed, DONE_SINCE, { q: 'ворота' }, load)).feed
    expect(asked).toEqual([
      { q: 'ворота', before: DONE_SINCE },
      { q: 'ворота', before: 'c1' },
      { q: 'ворота', before: 'c2' },
    ])
    expect(feed.tasks.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    // The last page was the last: asking again asks nothing.
    const after = await loadNextPage(feed, DONE_SINCE, { q: 'ворота' }, load)
    expect(after).toEqual({ feed, page: null })
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('leaves the feed as it was when a page does not come', async () => {
    const feed = withPage(emptyFeed('k'), page(['a'], 'c1'))
    await expect(loadNextPage(feed, DONE_SINCE, {}, async () => Promise.reject(new Error('нет связи')))).rejects.toThrow('нет связи')
    expect(feed.tasks.map((t) => t.id)).toEqual(['a'])
    expect(feed.next).toBe('c1')
  })
})

describe('the rows besides the list’s own', () => {
  it('are the archive’s tasks, then the chat matches the list had not got; none twice, none the list has, no subtasks', () => {
    const own = new Set(['own'])
    const fromArchive = [task('a'), task('own'), task('s', null, 'a')]
    const fromChat = [task('b'), task('a'), task('c')]
    expect(olderTasks(own, fromArchive, fromChat).map((t) => t.id)).toEqual(['a', 'b', 'c'])
    expect(olderTasks(own)).toEqual([])
  })

  it('go newest completion first, the id breaking a tie', () => {
    const rows = [
      { task: task('a', '2026-09-01T00:00:00.000Z') },
      { task: task('c', '2026-09-03T00:00:00.000Z') },
      { task: task('b', '2026-09-03T00:00:00.000Z') },
    ]
    expect(rows.sort(byCompletion).map((row) => row.task.id)).toEqual(['c', 'b', 'a'])
  })

  it('look for the matches of the chat search the screen does not know, and none without a search', () => {
    const known = new Set(['a'])
    expect(unknownMatches(new Set(['a', 'b', 'c']), (id) => known.has(id))).toEqual(['b', 'c'])
    expect(unknownMatches(undefined, () => false)).toEqual([])
    expect(unknownMatches(new Set(['a']), (id) => known.has(id))).toEqual([])
  })
})


describe('authorized history loader', () => {
  const page = (id: string, next: string | null = null) => ({ tasks: [task(id)], matchingIds: [id], next, complete: next === null })
  it('clears synchronously, aborts and discards delayed responses across privacy/workspace changes', async () => {
    let finish!: (value: ReturnType<typeof page>) => void
    const read = vi.fn((_q, _signal?: AbortSignal) => new Promise<ReturnType<typeof page>>((resolve) => { finish = resolve }))
    const loader = new HistoryLoader(read)
    loader.invalidate('session-A/access-1/workspace-1')
    const loading = loader.load({ scope: 'all' })
    const signal = read.mock.calls[0]![1]!
    loader.invalidate('session-B/access-2/workspace-2')
    expect(signal.aborted).toBe(true)
    expect(loader.snapshot()).toMatchObject({ tasks: [], matchingIds: [], next: null, complete: false, loading: false })
    finish(page('stale', 'cursor'))
    await loading
    expect(loader.snapshot().tasks).toEqual([])
    loader.dispose()
  })
  it('replaces filters, merges matching IDs and family context and keeps server completeness', async () => {
    const read = vi.fn().mockResolvedValueOnce(page('a', 'cursor-a')).mockResolvedValueOnce(page('b')).mockResolvedValueOnce(page('c'))
    const loader = new HistoryLoader(read)
    await loader.load({ scope: 'all', dueFrom: '2026-01-01', dueTo: '2026-01-31' })
    await loader.load({ scope: 'all', dueFrom: '2026-01-01', dueTo: '2026-01-31' })
    expect(read.mock.calls[1]![0]).toMatchObject({ before: 'cursor-a' })
    expect(loader.snapshot()).toMatchObject({ matchingIds: ['a', 'b'], complete: true, next: null })
    await loader.load({ scope: 'all', status: 'review' })
    expect(loader.snapshot().matchingIds).toEqual(['c'])
    expect(read.mock.calls[2]![0]).not.toHaveProperty('before')
    loader.dispose()
  })
  it('propagates failures and clears old tasks/cursor without marking an empty result complete', async () => {
    const error = new Error('403')
    const read = vi.fn().mockResolvedValueOnce(page('private', 'cursor')).mockRejectedValueOnce(error)
    const loader = new HistoryLoader(read)
    await loader.load({ scope: 'all' })
    await expect(loader.load({ scope: 'all' })).rejects.toBe(error)
    expect(loader.snapshot()).toEqual({ tasks: [], matchingIds: [], next: null, complete: false, loading: false, error })
    loader.dispose()
  })
})
