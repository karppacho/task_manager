import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { buildEmployeeTasksModel, periodPreset, type EmployeeTasksReadInput, type EmployeeTasksReadResponse, type UserDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { demoRating } from '../pulse/demo'
import { canViewerSee, type Lookup } from '../workspace'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import { readEmployeeTasks } from './employeeTasksApi'

interface Snapshot {
  key: object | null
  revision: string
  data: EmployeeTasksReadResponse | null
  loading: boolean
  error: unknown
}
const currentRevision = () => `${sessionRevision()}|${contentGeneration()}`

/** One mounted consumer owns its request and result. Nothing is cached across pages or sessions. */
export function createEmployeeTasksLoader(read = readEmployeeTasks, revision = currentRevision) {
  let snapshot: Snapshot = { key: null, revision: '', data: null, loading: false, error: null }
  let sequence = 0
  let controller: AbortController | null = null
  const listeners = new Set<() => void>()
  const publish = (next: Snapshot) => { snapshot = next; for (const listener of listeners) listener() }
  const clear = () => {
    sequence++
    controller?.abort()
    controller = null
    publish({ key: null, revision: '', data: null, loading: false, error: null })
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    clear,
    async load(input: Partial<EmployeeTasksReadInput>, key: object): Promise<void> {
      clear()
      const own = sequence
      const expected = revision()
      const request = new AbortController()
      controller = request
      publish({ key, revision: expected, data: null, loading: true, error: null })
      const current = () => own === sequence && !request.signal.aborted && expected === revision()
      try {
        const data = await read(input, request.signal)
        if (current()) publish({ key, revision: expected, data, loading: false, error: null })
      } catch (error) {
        if (current()) publish({ key, revision: expected, data: null, loading: false, error })
      } finally {
        if (controller === request) controller = null
      }
    },
  }
}

/** Full model23. `workspace` is the source identity: a new workspace/access snapshot invalidates this consumer. */
export function useEmployeeTasks(workspace: object, { viewer, lookup }: { viewer: UserDto; lookup: Lookup }, input: Partial<EmployeeTasksReadInput> = {}, enabled = true) {
  const content = useContentGeneration()
  const session = sessionRevision()
  const revision = `${session}|${content}`
  const inputKey = JSON.stringify({ state: input.state ?? 'active', ...(input.employeeIds ? { employeeIds: [...new Set(input.employeeIds.map(id => id.toLowerCase()))].sort() } : {}) })
  const key = useMemo(() => ({ workspace, inputKey }), [workspace, inputKey])
  const demo = useMemo((): EmployeeTasksReadResponse | null => {
    if (!DEMO || !enabled) return null
    const query: Partial<EmployeeTasksReadInput> = JSON.parse(inputKey)
    const tasks = [...lookup.tasks.values()].filter(task => canViewerSee(viewer, task, lookup))
    const model = buildEmployeeTasksModel(tasks, query.employeeIds ?? [...lookup.users.keys()], viewer.id, query.state, lookup.now)
    const rating = demoRating(periodPreset('week', lookup.now), lookup.now)
    const scores = new Map(rating.rows.map(row => [row.userId, { score: row.points, place: row.place }]))
    return { ...model, employees: model.employees.map(employee => ({ ...employee, weeklyRating: scores.get(employee.employeeId) ?? null })) }
  }, [enabled, inputKey, lookup, viewer])
  const [loader] = useState(() => createEmployeeTasksLoader())
  const stored = useSyncExternalStore(loader.subscribe, loader.getSnapshot)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(value => value + 1), [])

  useEffect(() => {
    // Clear immediately on access loss, before a delayed response or the next React effect can restore it.
    const offContent = onContentChange(loader.clear)
    const offSession = onSessionEnded(loader.clear)
    return () => { offContent(); offSession(); loader.clear() }
  }, [loader])
  useEffect(() => {
    if (!enabled || DEMO) { loader.clear(); return }
    void loader.load(JSON.parse(inputKey) as Partial<EmployeeTasksReadInput>, key)
    return loader.clear
  }, [loader, key, inputKey, revision, enabled, attempt])

  const own = enabled && !DEMO && stored.key === key && stored.revision === revision
  return {
    data: own ? stored.data : demo,
    loading: enabled && !DEMO && (!own || stored.loading),
    error: own ? stored.error : null,
    unavailable: DEMO && !demo,
    retry,
  }
}
