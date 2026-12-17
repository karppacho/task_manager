import { branchIds, buildTreeRows, searchTree, type EmployeeTaskCategory, type EmployeeTasksReadResponse, type EmployeeTaskState, type TreeRow, type UserDto } from '@task-manager/shared/model'
import { divisionTree } from '../structure/presentation'
import { EMPLOYEE_CATEGORIES } from './employeeNavigation'
import type { TreeCamera } from './treeCanvasModel'

/** A owns persistence, scroll and history. Search never changes the saved expansion. */
export interface TeamTreeViewState {
  state: EmployeeTaskState
  query: string
  collapsedIds: readonly string[]
  showDisabled: boolean
  camera?: TreeCamera
}

export type TeamTreeLayout = 'mobile' | 'compact' | 'desktop'

/** Scrollbar appearance can shrink the component across a breakpoint. Keep that change from feeding back. */
export function chooseTeamTreeLayout(previous: TeamTreeLayout | null, width: number, maxScrollbarGutter = 0): TeamTreeLayout {
  const margin = Math.max(24, maxScrollbarGutter)
  if (width <= 900 || (previous === 'mobile' && width <= 900 + margin)) return 'mobile'
  if (width <= 1280 || (previous !== null && previous !== 'desktop' && width <= 1280 + margin)) return 'compact'
  return 'desktop'
}

function hierarchy(rows: readonly TreeRow[]) {
  const roots: string[] = [], parents = new Map<string, string | null>(), children = new Map<string, string[]>()
  const stack: string[] = []
  for (const row of rows) {
    const parent = row.depth ? stack[row.depth - 1] : null
    parents.set(row.id, parent)
    children.set(row.id, [])
    if (parent) children.get(parent)!.push(row.id)
    else roots.push(row.id)
    stack[row.depth] = row.id
    stack.length = row.depth + 1
  }
  return { roots, parents, children }
}

export function projectTeamTree(users: readonly UserDto[], view: TeamTreeViewState, divisionId: string | null = null) {
  const scope = divisionTree([...users], divisionId)
  // Shared helpers repair loops/missing managers and promote reports of hidden disabled people.
  const allRows = buildTreeRows(scope.people, { showDisabled: view.showDisabled })
  const tree = hierarchy(allRows)
  const search = view.query.trim() ? searchTree(scope.people, view.query, view.showDisabled) : null
  const rows = search ? buildTreeRows(search.people, { showDisabled: view.showDisabled })
    : buildTreeRows(scope.people, { showDisabled: view.showDisabled, collapsed: new Set(view.collapsedIds) })
  return {
    ...tree, rows, allRows, search,
    users: new Map(scope.people.map(user => [user.id, user])),
    visible: new Set(rows.map(row => row.id)),
    branches: branchIds(scope.people, view.showDisabled),
    // Ancestors retained only for directory context are not employees of the selected division.
    scopeIds: new Set(allRows.filter(row => scope.matched.has(row.id)).map(row => row.id)),
  }
}

export function defaultTeamTreeView(users: readonly UserDto[], divisionId: string | null = null): TeamTreeViewState {
  const view: TeamTreeViewState = { state: 'active', query: '', collapsedIds: [], showDisabled: false }
  const tree = projectTeamTree(users, view, divisionId)
  const expanded = new Set(tree.roots)
  const firstBranch = tree.allRows.find(row => row.depth === 1 && row.reportCount > 0)
  if (firstBranch) expanded.add(firstBranch.id)
  return { ...view, collapsedIds: tree.branches.filter(id => !expanded.has(id)) }
}

export function toggleTeamBranch(view: TeamTreeViewState, id: string): TeamTreeViewState {
  if (view.query.trim()) return view
  const collapsed = new Set(view.collapsedIds)
  if (!collapsed.delete(id)) collapsed.add(id)
  return { ...view, collapsedIds: [...collapsed] }
}

/** Fixed branch slots derived from the full hierarchy, independent of search/expansion. */
export function teamBranchRows(ids: readonly string[]): string[][] {
  const rows: string[][] = []
  for (let i = 0; i < ids.length; i += 4) rows.push(ids.slice(i, i + 4))
  return rows
}

/** Project authoritative model23 IDs; never classify tasks or sum employee summaries here. */
export function scopedTeamTasks(model: EmployeeTasksReadResponse, scopeIds: ReadonlySet<string>) {
  const ids: Record<EmployeeTaskCategory, Set<string>> = { assigned: new Set(), selfAssigned: new Set(), common: new Set() }
  const people = new Map(model.employees.map(employee => [employee.employeeId, employee]))
  const total = new Set<string>()
  for (const employeeId of scopeIds) {
    const employee = people.get(employeeId)
    if (!employee) continue
    for (const { id: category } of EMPLOYEE_CATEGORIES) for (const id of employee.taskIds[category]) {
      ids[category].add(id)
      total.add(id)
    }
  }
  return { ids, total, complete: [...scopeIds].every(id => people.has(id)) }
}
