import { useEffect, useMemo, useState } from 'react'
import type { EmployeeTasksReadResponse, Task } from '@task-manager/shared/model'
import { api } from '../api'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import type { Lookup } from '../workspace'
import { loadEmployeeTaskRows, type EmployeeTaskRows } from './employeeTaskRows'

export function useEmployeeTaskRows(model: EmployeeTasksReadResponse | null, employeeId: string, lookup: Lookup, keep: (tasks: readonly Task[]) => void) {
  const generation = useContentGeneration(), session = sessionRevision()
  const key = useMemo(() => ({ model, employeeId, known: lookup.tasks, generation, session }), [model, employeeId, lookup.tasks, generation, session])
  const [stored, setStored] = useState<{ key: object; data: EmployeeTaskRows | null; error: unknown } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!model) { setStored(null); return }
    let alive = true
    const current = () => alive && generation === contentGeneration() && session === sessionRevision()
    const clear = () => { alive = false; setStored(null) }
    const offContent = onContentChange(clear), offSession = onSessionEnded(clear)
    setStored(null)
    void loadEmployeeTaskRows(model, employeeId, lookup.tasks, api.tasksByIds, current).then(
      data => {
        if (!current()) return
        setStored({ key, data, error: null })
        if (data.fetched.length) keep(data.fetched)
      },
      error => { if (current()) setStored({ key, data: null, error }) },
    )
    return () => { alive = false; offContent(); offSession() }
  }, [key, model, employeeId, lookup.tasks, keep, generation, session, attempt])
  const own = stored?.key === key ? stored : null
  return { data: own?.data ?? null, error: own?.error ?? null, loading: model !== null && own === null, retry: () => setAttempt(value => value + 1) }
}
