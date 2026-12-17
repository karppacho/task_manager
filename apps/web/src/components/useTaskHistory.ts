import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Task, TaskHistoryPage, TaskHistoryQuery } from '@task-manager/shared/model'
import { api } from '../api'
import { useLive } from '../chat/useLive'
import { readCompleteTaskHistory, type ReadTaskHistory } from '../historyTasks'
import { listChangeOf } from '../liveTasks'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'

interface Snapshot {
  key: object | null
  revision: string
  page: TaskHistoryPage | null
  loading: boolean
  error: unknown
}
const empty = (): Snapshot => ({ key: null, revision: '', page: null, loading: false, error: null })
const revisionNow = () => `${sessionRevision()}|${contentGeneration()}`

/** One atomic complete result per mounted query. Its family context is kept only after the last guard. */
export function createTaskHistoryLoader(read: ReadTaskHistory = api.history, revision = revisionNow) {
  let value = empty(), sequence = 0
  let controller: AbortController | undefined
  const listeners = new Set<() => void>()
  const publish = (next: Snapshot) => { value = next; for (const listener of listeners) listener() }
  const clear = () => {
    sequence++
    controller?.abort()
    controller = undefined
    publish(empty())
  }
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    clear,
    async load(query: Partial<TaskHistoryQuery>, key: object, keep: (tasks: readonly Task[]) => void, active = () => true) {
      clear()
      const request = new AbortController(), own = sequence, expected = revision()
      controller = request
      const current = () => own === sequence && expected === revision() && active() && !request.signal.aborted
      publish({ key, revision: expected, page: null, loading: true, error: null })
      try {
        const page = await readCompleteTaskHistory(query, read, request.signal, current)
        if (!current()) return
        keep(page.tasks)
        publish({ key, revision: expected, page, loading: false, error: null })
      } catch (error) {
        if (current()) publish({ key, revision: expected, page: null, loading: false, error })
      } finally {
        if (controller === request) controller = undefined
      }
    },
  }
}

export function useTaskHistory(workspace: object, accessKey: string, query: Partial<TaskHistoryQuery> | null, keep: (tasks: readonly Task[]) => void) {
  const content = useContentGeneration(), revision = `${sessionRevision()}|${content}`
  const queryKey = JSON.stringify(query)
  const [live, setLive] = useState(0), [attempt, setAttempt] = useState(0)
  const [loader] = useState(() => createTaskHistoryLoader())
  const invalidate = useCallback(() => { loader.clear(); setLive(value => value + 1) }, [loader])
  useLive(event => { if (listChangeOf(event)) invalidate() }, { onReconnect: invalidate })
  const key = useMemo(() => ({ workspace, accessKey, queryKey, live, attempt }), [workspace, accessKey, queryKey, live, attempt])
  const latest = useRef(key)
  latest.current = key
  const stored = useSyncExternalStore(loader.subscribe, loader.getSnapshot)
  useEffect(() => {
    const offContent = onContentChange(loader.clear), offSession = onSessionEnded(loader.clear)
    return () => { offContent(); offSession(); loader.clear() }
  }, [loader])
  useEffect(() => {
    if (queryKey !== 'null') void loader.load(JSON.parse(queryKey) as Partial<TaskHistoryQuery>, key, keep, () => latest.current === key)
    else loader.clear()
    return loader.clear
  }, [loader, key, queryKey, revision, keep])
  const own = stored.key === key && stored.revision === revision
  return {
    page: own ? stored.page : null,
    loading: query !== null && (!own || stored.loading),
    error: own ? stored.error : null,
    retry: useCallback(() => setAttempt(value => value + 1), []),
  }
}
