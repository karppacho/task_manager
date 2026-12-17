import type { Task, TaskHistoryPage, TaskHistoryQuery } from '@task-manager/shared/model'
import { HistoryLoader } from './archive'

export type ReadTaskHistory = (query: Partial<TaskHistoryQuery>, signal?: AbortSignal) => Promise<TaskHistoryPage>

/** Complete matching rows and their authorized family context, never a silently truncated first page. */
export async function readCompleteTaskHistory(
  query: Partial<TaskHistoryQuery>,
  read: ReadTaskHistory,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
): Promise<TaskHistoryPage> {
  const loader = new HistoryLoader(read)
  const stop = () => loader.invalidate('cancelled')
  const check = () => {
    signal.throwIfAborted()
    if (!isCurrent()) throw new DOMException('Данные задач изменились', 'AbortError')
  }
  signal.addEventListener('abort', stop, { once: true })
  const cursors = new Set<string>()
  try {
    while (true) {
      check()
      await loader.load(query)
      check()
      const page = loader.snapshot()
      if (page.complete && page.next === null) return { tasks: page.tasks, matchingIds: page.matchingIds, next: null, complete: true }
      if (!page.next || cursors.has(page.next)) throw new Error('Не удалось получить полную историю задач. Повторите загрузку.')
      cursors.add(page.next)
    }
  } finally {
    signal.removeEventListener('abort', stop)
    loader.dispose()
  }
}

/** Context-only parents/siblings never become rows. Apply all local filters before nesting children. */
export function matchingHistoryRows(page: Pick<TaskHistoryPage, 'tasks' | 'matchingIds'>): Task[] {
  const ids = new Set(page.matchingIds)
  return page.tasks.filter(task => ids.has(task.id))
}

export function standaloneTaskRows<T extends { task: Pick<Task, 'id' | 'parentId'> }>(rows: readonly T[]): T[] {
  const ids = new Set(rows.map(row => row.task.id))
  return rows.filter(row => row.task.parentId === null || !ids.has(row.task.parentId))
}
