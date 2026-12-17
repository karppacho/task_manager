import {
  checkHotLimit,
  matchesQuery,
  matchesClosedPeriod,
  matchesDuePeriod,
  moscowParts,
  taskMatchesDivision,
  belongsToDivision,
  responsibleIdsOf,
  type Task,
  type WorkspaceDto,
} from '@task-manager/shared/model'
import { moscowToday } from '../dates'
import { festivalWorkspace } from './demoFestival'
import type { TaskApi } from './index'

/** Guards the demo data against breaking the one-hot-task rule when someone edits the seeds. */
function assertHotLimit(tasks: Task[]): void {
  const openHot = tasks.filter((task) => task.priority === 'hot' && task.status !== 'done')
  for (const task of openHot) {
    for (const id of responsibleIdsOf(task)) {
      const sameResponsible = openHot.filter((t) => responsibleIdsOf(t).includes(id)).map((t) => t.id)
      if (!checkHotLimit(sameResponsible, task.id).ok) throw new Error(`Hot limit broken by ${task.id}`)
    }
  }
}

let snapshot: WorkspaceDto | null = null
export function mockWorkspace(): WorkspaceDto { if (!snapshot) throw new Error('Demo workspace not loaded'); return snapshot }
export function changeMockWorkspace(change: (value: WorkspaceDto) => void): void {
  if (!snapshot) return
  change(snapshot)
  const current = snapshot.users.find(user => user.id === snapshot!.me.id)
  if (current) snapshot.me = { ...current, rights: snapshot.me.rights }
}
export const mockApi: TaskApi = {
  async loadWorkspace() {
    if (snapshot) return structuredClone(snapshot)
    // Dates are relative to today so overdue/hot cases always look realistic.
    const today = moscowToday()
    snapshot = festivalWorkspace(today)
    if (import.meta.env.DEV) assertHotLimit(snapshot.tasks)
    return structuredClone(snapshot)
  },
  async tasksByIds(ids) {
    const { tasks } = await mockApi.loadWorkspace()
    const asked = new Set(ids)
    const families = new Set(tasks.filter((task) => asked.has(task.id)).map((task) => task.parentId ?? task.id))
    return { tasks: tasks.filter((task) => families.has(task.parentId ?? task.id)) }
  },
  // The demo's list has no window (no doneSince): every done task is on it already, nothing lies past it.
  async archive() {
    return { tasks: [], next: null }
  },
  // DEMO history is exactly the fictional workspace; no invented server history or permissions.
  async history(query, signal) {
    signal?.throwIfAborted()
    const workspace = await mockApi.loadWorkspace()
    signal?.throwIfAborted()
    const people = new Map(workspace.users.map((user) => [user.id, user]))
    const matching = workspace.tasks.filter((task) => {
      const responsible = responsibleIdsOf(task).flatMap(id => people.get(id) ?? [])
      const created = moscowParts(new Date(task.createdAt)).date
      const end = task.dueDate && task.dueDate > created ? task.dueDate : created
      return (!query.responsibleId || responsibleIdsOf(task).includes(query.responsibleId)) &&
        (!query.authorId || task.authorId === query.authorId) && (!query.unitId || responsible.some(person => person.unitId === query.unitId)) &&
        (!query.status || task.status === query.status) && (!query.priority || task.priority === query.priority) &&
        (!query.employeeDivisionId || responsible.some(person => belongsToDivision(person, query.employeeDivisionId!))) &&
        taskMatchesDivision(task, query.taskDivisionId ?? null, query.includeCompany, query.taskDivisionScope) &&
        matchesQuery(task, query.q ?? '', undefined, responsible) && matchesClosedPeriod(task, query.from ?? null, query.to ?? null) &&
        matchesDuePeriod(task, query.dueFrom, query.dueTo) &&
        (!query.windowFrom || created <= query.windowTo! && end >= query.windowFrom)
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    const start = query.before ? matching.findIndex((task) => `${task.createdAt}|${task.id}` === query.before) + 1 : 0
    if (query.before && start === 0) throw new Error('Неверная страница DEMO-истории')
    const page = matching.slice(start, start + (query.limit ?? 50))
    const families = new Set(page.map((task) => task.parentId ?? task.id))
    const next = start + page.length < matching.length ? `${page[page.length - 1]!.createdAt}|${page[page.length - 1]!.id}` : null
    return { tasks: workspace.tasks.filter((task) => families.has(task.parentId ?? task.id)), matchingIds: page.map((task) => task.id), next, complete: next === null }
  },
}
