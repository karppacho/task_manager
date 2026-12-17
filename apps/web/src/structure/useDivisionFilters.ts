import { useEffect, useState } from 'react'
import { readParam, writeParams } from '../urlState'
import type { Lookup } from '../workspace'
import { taskDivisionParams, taskDivisionSelection, taskOnlyDivisionState } from './taskDivisionFilter'

const EVENT = 'company-division-filters'
const read = () => ({ employeeDivisionId: readParam('employeeDivisionId'), taskDivisionId: readParam('taskDivisionId'), taskDivisionScope: readParam('taskDivisionScope') === 'company' ? 'company' as const : readParam('taskDivisionScope') === 'unspecified' ? 'unspecified' as const : null, includeCompany: readParam('includeCompany') === 'true' })
export function writeDivisionFilters(values: Record<string, string | null>) { writeParams(values); window.dispatchEvent(new Event(EVENT)) }
export function useDivisionFilters(lookup: Lookup, taskOnly = false) {
  const [raw, setValue] = useState(read)
  // Normalize before filtering, so even the first frame of an old link has no hidden employee/combined scope.
  const value = taskOnly ? taskOnlyDivisionState(raw) : raw
  const [notice, setNotice] = useState('')
  // Like useUrlState, screen filters survive history returns that close layers. Their old URL is
  // transient; Shell restores the current state after the layer registry finishes going back.
  useEffect(() => { const sync = () => setValue(read()); window.addEventListener(EVENT, sync); return () => window.removeEventListener(EVENT, sync) }, [])
  useEffect(() => {
    if (taskOnly && (readParam('employeeDivisionId') !== null || readParam('includeCompany') !== null || readParam('taskDivisionScope') !== raw.taskDivisionScope || raw.taskDivisionScope && raw.taskDivisionId)) {
      writeDivisionFilters(taskDivisionParams(taskDivisionSelection(value)))
    }
  }, [taskOnly, raw.employeeDivisionId, raw.includeCompany, raw.taskDivisionId, raw.taskDivisionScope])
  useEffect(() => {
    const invalid = [value.employeeDivisionId, value.taskDivisionId].filter((id): id is string => Boolean(id) && (!lookup.divisions.has(id!) || Boolean(lookup.divisions.get(id!)?.archivedAt)))
    if (!invalid.length) return
    setNotice('Выбранное подразделение удалено или архивировано. Фильтр сброшен.')
    writeDivisionFilters({ ...(invalid.includes(value.employeeDivisionId ?? '') ? { employeeDivisionId: null } : {}), ...(invalid.includes(value.taskDivisionId ?? '') ? { taskDivisionId: null, includeCompany: null } : {}) })
  }, [lookup.divisions, value.employeeDivisionId, value.taskDivisionId])
  function change(params: Record<string, string | null>) {
    setNotice('')
    writeDivisionFilters(params)
  }
  return {
    ...value,
    notice,
    dismissNotice: () => setNotice(''),
    setEmployee: (id: string | null) => change({ employeeDivisionId: id }),
    setTask: (id: string | null) => change({ taskDivisionId: id, taskDivisionScope: null, ...(id ? {} : { includeCompany: null }) }),
    setTaskSelection: (selection: string | null) => change(taskDivisionParams(selection)),
    setCompany: (on: boolean) => change({ includeCompany: on ? 'true' : null }),
    clear: () => change({ employeeDivisionId: null, taskDivisionId: null, taskDivisionScope: null, includeCompany: null }),
  }
}
