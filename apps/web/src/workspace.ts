import { participantIds, responsibleIdsOf } from '@task-manager/shared/model'
import {
  buildOrg,
  canSee,
  isOverdue,
  progress,
  type Actor,
  type DirectoryItem,
  type DepartmentDto,
  type DivisionDto,
  type OfficeDto,
  type Org,
  type Progress,
  type Task,
  type UserDto,
  type VisibilityContext,
  type WorkspaceDto,
} from '@task-manager/shared/model'
import { formatDue, moscowToday } from './dates'
import { taskDivisionLabel } from './structure/model'

export interface Lookup {
  now: Date
  /** Moscow date, YYYY-MM-DD. */
  today: string
  users: Map<string, UserDto>
  /** The contact directory includes colleagues beyond this visible tree. */
  treeUserIds?: ReadonlySet<string>
  assignableUserIds?: ReadonlySet<string>
  directionRootId?: string | null
  /** The company tree: visibility, whom tasks may go to, the «Структура» page. */
  org: Org
  units: Map<string, DepartmentDto>
  divisions: Map<string, DivisionDto>
  /** Places shared by departments (wave C); a person has at most one, apart from the department. */
  offices: Map<string, OfficeDto>
  positions: Map<string, DirectoryItem>
  tasks: Map<string, Task>
  subtasksByParent: Map<string, Task[]>
}

const NO_TASKS: ReadonlyMap<string, Task> = new Map()

/**
 * `extra` — tasks the list has not got, loaded on demand (an old done task from a link, a page of the archive; «Долг» 16): a card
 * and a link find them in `tasks` as well. The workspace's copy of a task wins, it is the fresher one after a reload.
 */
export function buildLookup(workspace: WorkspaceDto, now: Date, extra: ReadonlyMap<string, Task> = NO_TASKS): Lookup {
  const own = byId(workspace.tasks)
  const all = extra.size === 0 ? workspace.tasks : [...workspace.tasks, ...[...extra.values()].filter((task) => !own.has(task.id))]
  const subtasksByParent = new Map<string, Task[]>()
  for (const task of all) {
    if (task.parentId === null) continue
    subtasksByParent.set(task.parentId, [...(subtasksByParent.get(task.parentId) ?? []), task])
  }
  // `me` goes last so that it wins: the directory lists the viewer too, but only `me` carries the viewer's own `rights`.
  const users = byId([...workspace.users, workspace.me])
  return {
    now,
    today: moscowToday(now),
    users,
    ...(workspace.tree ? {
      treeUserIds: new Set(workspace.tree.userIds),
      directionRootId: workspace.tree.rootId,
      assignableUserIds: new Set(workspace.tree.assignableUserIds),
    } : {}),
    org: buildOrg([...users.values()], { preserveVisibleRoots: workspace.tree?.rootId != null }),
    units: byId(workspace.units),
    divisions: byId(workspace.divisions ?? []),
    // An offline copy of the workspace cached before offices existed has none.
    offices: byId(workspace.offices ?? []),
    positions: byId(workspace.positions),
    tasks: all === workspace.tasks ? own : byId(all),
    subtasksByParent,
  }
}

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]))
}

export function treePeople(lookup: Lookup): UserDto[] {
  return [...lookup.users.values()].filter(user => !lookup.treeUserIds || lookup.treeUserIds.has(user.id))
}

/**
 * The workspace with `changed` in place: a task of the same id is replaced, a new one is added (a live update carries the task,
 * «Долг» 16). The same object when nothing is given, so what is built from it is not recalculated for nothing.
 */
export function upsertTasks(workspace: WorkspaceDto, changed: readonly Task[]): WorkspaceDto {
  if (changed.length === 0) return workspace
  const fresh = byId(changed)
  const tasks = workspace.tasks.map((task) => {
    const next = fresh.get(task.id)
    if (next) fresh.delete(task.id)
    return next ?? task
  })
  return { ...workspace, tasks: [...tasks, ...fresh.values()] }
}

/** The workspace without these tasks (the viewer no longer sees them); the same object when none of them is there. */
export function removeTasks(workspace: WorkspaceDto, ids: Iterable<string>): WorkspaceDto {
  const gone = new Set(ids)
  if (!workspace.tasks.some((task) => gone.has(task.id))) return workspace
  return { ...workspace, tasks: workspace.tasks.filter((task) => !gone.has(task.id)) }
}

export function fullName(user: Pick<UserDto, 'firstName' | 'lastName'>): string {
  return `${user.firstName} ${user.lastName}`.trim()
}

export function initials(user: UserDto): string {
  return `${user.firstName.charAt(0)}${user.lastName.charAt(0)}`.toUpperCase()
}

/** Server data may mention someone the directory no longer lists; show a placeholder instead of failing. */
export function findUser(lookup: Lookup, id: string): UserDto {
  return (
    lookup.users.get(id) ?? {
      id,
      login: '',
      firstName: 'Неизвестный',
      lastName: 'пользователь',
      role: 'member',
      managerId: null,
      jobTitle: '',
      positionId: null,
      unitId: null,
      officeId: null,
      phone: null,
      email: null,
      lastLoginAt: null,
      isAdmin: false,
      disabled: true,
      avatarVersion: null,
      divisionScope: 'unspecified',
      divisionIds: [],
      headedUnitIds: [],
      workSchedule: null,
    }
  )
}

/** People who can be picked as a responsible or coexecutor. */
export function activeUsers(lookup: Lookup): UserDto[] {
  return [...lookup.users.values()].filter((user) => !user.disabled).sort(byName)
}

export function byName(a: UserDto, b: UserDto): number {
  return Number(b.role === 'owner') - Number(a.role === 'owner') || fullName(a).localeCompare(fullName(b), 'ru')
}

/** What canSee needs beyond the task itself: the parent, or who works on its subtasks. */
export function visibilityContext(task: Task, lookup: Lookup): VisibilityContext {
  if (task.parentId !== null) return { org: lookup.org, parent: lookup.tasks.get(task.parentId) }
  const subtasks = lookup.subtasksByParent.get(task.id) ?? []
  return { org: lookup.org, subtaskParticipantIds: subtasks.filter(s => !s.visibility || s.visibility === 'legacy').flatMap(participantIds) }
}

export function canViewerSee(viewer: Actor, task: Task, lookup: Lookup): boolean {
  return canSee(viewer, task, visibilityContext(task, lookup))
}

/** Everything a card, row or panel needs about one task, resolved once. */
export interface TaskView {
  divisionLabel?: string
  task: Task
  author: UserDto
  responsible: UserDto
  responsibles?: UserDto[]
  coexecutors: UserDto[]
  /** Unit of the responsible. */
  unit: DirectoryItem | null
  hot: boolean
  overdue: boolean
  dueLabel: string
  progress: Progress
}

export function resolveTask(task: Task, lookup: Lookup): TaskView {
  const responsible = findUser(lookup, task.responsibleId)
  const overdue = isOverdue(task, lookup.now)
  return {
    task,
    divisionLabel: taskDivisionLabel(task, lookup.divisions),
    author: findUser(lookup, task.authorId),
    responsible,
    responsibles: responsibleIdsOf(task).map(id => findUser(lookup, id)),
    coexecutors: task.coexecutorIds.map((id) => findUser(lookup, id)),
    unit: responsible.unitId ? (lookup.units.get(responsible.unitId) ?? null) : null,
    hot: task.priority === 'hot' && task.status !== 'done',
    overdue,
    dueLabel: formatDue(task, lookup.today, overdue),
    progress: progress(task),
  }
}

// A date-only deadline lasts the whole day, so it sorts after any timed one.
const dueKey = (task: Task) => `${task.dueDate} ${task.dueTime ?? '24:00'}`

/** Open before done; then hot, overdue, and the nearest deadline. */
export function byUrgency(a: TaskView, b: TaskView): number {
  const isDone = (view: TaskView) => Number(view.task.status === 'done')
  return (
    isDone(a) - isDone(b) ||
    Number(b.hot) - Number(a.hot) ||
    Number(b.overdue) - Number(a.overdue) ||
    dueKey(a.task).localeCompare(dueKey(b.task))
  )
}
