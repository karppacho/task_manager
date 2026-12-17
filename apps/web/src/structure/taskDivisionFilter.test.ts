import { afterEach, describe, expect, it, vi } from 'vitest'
import { filterTasks, hasActiveFilters, NO_FILTERS } from '@task-manager/shared/model'
import { archiveQueryOf, feedKey } from '../archive'
import { mockApi } from '../api/mock'
import { writeDivisionFilters } from './useDivisionFilters'
import { taskDivisionParams, taskDivisionSelection, taskOnlyDivisionState } from './taskDivisionFilter'

afterEach(() => vi.unstubAllGlobals())

describe('one task-owned division filter', () => {
  it('ignores legacy employee membership and includeCompany even before URL cleanup', async () => {
    const state = await mockApi.loadWorkspace()
    const [projectA, projectB] = state.divisions
    const responsible = { ...state.users[1], divisionScope: 'selected' as const, divisionIds: [projectA.id] }
    const base = { ...state.tasks[0], responsibleId: responsible.id }
    const tasks = [
      { ...base, id: 'projectB', divisionScope: 'division' as const, divisionId: projectB.id },
      { ...base, id: 'projectA', divisionScope: 'division' as const, divisionId: projectA.id },
      { ...base, id: 'common', divisionScope: 'company' as const, divisionId: null },
      { ...base, id: 'unknown', divisionScope: 'unspecified' as const, divisionId: null },
    ]
    const rows = tasks.map(task => ({ task, responsible, unit: null, hot: false, overdue: false }))
    const legacy = { employeeDivisionId: projectA.id, taskDivisionId: projectB.id, taskDivisionScope: null, includeCompany: true }
    const single = taskOnlyDivisionState(legacy)
    expect(filterTasks(rows, { ...NO_FILTERS, ...single }, '2026-11-09').map(row => row.task.id)).toEqual(['projectB'])
    expect(legacy.employeeDivisionId).toBe(projectA.id)
    expect(legacy.includeCompany).toBe(true)
    for (const [selection, expected] of [['company', ['common']], ['unspecified', ['unknown']], [null, ['projectB', 'projectA', 'common', 'unknown']]] as const) {
      const filters = { ...NO_FILTERS, ...taskOnlyDivisionState({ ...legacy, taskDivisionId: null, taskDivisionScope: selection }) }
      expect(filterTasks(rows, filters, '2026-11-09').map(row => row.task.id)).toEqual(expected)
      expect(hasActiveFilters(filters)).toBe(selection !== null)
    }
    const filtered = { ...NO_FILTERS, ...single, authorId: 'someone-else' }
    expect(filterTasks(rows, filtered, '2026-11-09')).toEqual([])
    expect(taskDivisionSelection({ ...legacy, taskDivisionScope: 'company' })).toBe('company')
  })

  it('writes exclusive URL choices and reset while preserving other filters and the current history entry', () => {
    let location = new URL('http://localhost/?view=list&q=report&prio=high&employeeDivisionId=old&includeCompany=true&taskDivisionId=old#anchor')
    const replaceState = vi.fn((_state, _title, href) => { location = new URL(href, location) })
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { get location() { return location }, history: { state: { layer: 1 }, replaceState }, dispatchEvent })
    for (const selection of ['company', 'unspecified', 'division-id', null]) {
      writeDivisionFilters(taskDivisionParams(selection))
      expect(location.searchParams.get('employeeDivisionId')).toBeNull()
      expect(location.searchParams.get('includeCompany')).toBeNull()
      expect(location.searchParams.get('taskDivisionScope')).toBe(selection === 'company' || selection === 'unspecified' ? selection : null)
      expect(location.searchParams.get('taskDivisionId')).toBe(selection === 'division-id' ? selection : null)
      expect(location.searchParams.get('q')).toBe('report')
      expect(location.searchParams.get('prio')).toBe('high')
      expect(location.hash).toBe('#anchor')
    }
    expect(replaceState).toHaveBeenCalledTimes(4)
    expect(replaceState.mock.calls[0][0]).toEqual({ layer: 1 })
    expect(dispatchEvent).toHaveBeenCalledTimes(4)
  })

  it('passes exact company/unspecified context to archive paging with independent cache keys', () => {
    const scope = { viewerId: 'viewer', mineOnly: true, authoredOnly: false }
    const company = archiveQueryOf({ ...NO_FILTERS, taskDivisionScope: 'company', query: 'chat' }, scope)
    const unspecified = archiveQueryOf({ ...NO_FILTERS, taskDivisionScope: 'unspecified', query: 'chat' }, scope)
    expect(company).toEqual({ q: 'chat', responsibleId: 'viewer', taskDivisionScope: 'company' })
    expect(unspecified).toEqual({ q: 'chat', responsibleId: 'viewer', taskDivisionScope: 'unspecified' })
    expect(feedKey(company)).not.toBe(feedKey(unspecified))
  })
})
