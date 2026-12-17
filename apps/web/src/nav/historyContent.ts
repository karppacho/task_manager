import { moscowParts } from '@task-manager/shared/model'
import { api } from '../api'
import { PeriodSelection } from '@task-manager/shared/model'
import { periodBounds } from '../components/period/period'
import { readCompleteTaskHistory, type ReadTaskHistory } from '../historyTasks'
import { contentGeneration, onContentChange } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import type { LoadRoadmapTasks } from './contentSlots'

/** Server overlap selection; the host owns invalidation of an already displayed snapshot. */
export function createLoadRoadmapTasks(read: ReadTaskHistory = api.history, now = () => new Date()): LoadRoadmapTasks {
  return async ({ period }, signal) => {
    const bounds = periodBounds(period, moscowParts(now()).date)
    const selection = PeriodSelection.parse(period.preset === 'all' ? { kind: 'all' } : { kind: 'range', ...bounds })
    const expected = `${sessionRevision()}|${contentGeneration()}`
    const controller = new AbortController()
    const stop = () => controller.abort()
    signal.addEventListener('abort', stop, { once: true })
    const offContent = onContentChange(stop), offSession = onSessionEnded(stop)
    try {
      signal.throwIfAborted()
      const page = await readCompleteTaskHistory({ scope: 'all', ...(selection.kind === 'range' ? { windowFrom: selection.from, windowTo: selection.to } : {}) }, read, controller.signal,
        () => expected === `${sessionRevision()}|${contentGeneration()}`)
      // Roadmap draws matching children too; family context outside the overlap is not a timeline row.
      const matching = new Set(page.matchingIds)
      return { tasks: page.tasks.filter(task => matching.has(task.id)), context: page.tasks, complete: true }
    } finally {
      signal.removeEventListener('abort', stop)
      offContent(); offSession()
    }
  }
}

export const loadRoadmapTasks = createLoadRoadmapTasks()
