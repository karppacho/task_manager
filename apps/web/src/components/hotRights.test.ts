import { describe, expect, it } from 'vitest'
import { allowedActions, buildOrg, type AdminRight, type Priority, type Task, type UserDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import type { Lookup } from '../workspace'
import { canAskHot } from './HotRequests'
import { priorityChoices } from './InlineFields'
import { canReplaceHot, movesHotFreely } from './ui'

// Who is offered «Снять флаг с …» and who has to ask: the author of a task, the owner, right 9 and right 11 (decision 4, wave C).

const person = (id: string, extra: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName: id,
  lastName: '',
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
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...extra,
})
const holder = (id: string, ...rights: AdminRight[]) => person(id, { rights })

const OWNER = person('owner', { role: 'owner', isAdmin: true })
const AUTHOR = person('author')
const OTHER_AUTHOR = person('other')
const SET_HOT = holder('r9', 'set_hot')
const EDIT_TASKS = holder('r11', 'edit_tasks')
const PROFILE_ONLY = holder('r3', 'edit_profile', 'invite')

// The responsible's other hot task is written by OTHER_AUTHOR.
const lookup = { tasks: new Map([['T-hot', { id: 'T-hot', authorId: OTHER_AUTHOR.id } as Task]]) } as unknown as Lookup
const hotLimit = new ApiRequestError(409, { error: 'hot_limit', conflictingTaskId: 'T-hot', conflictingTaskAuthorId: OTHER_AUTHOR.id })

describe('movesHotFreely', () => {
  it('is the owner, administrators, right 9 and right 11', () => {
    expect([OWNER, SET_HOT, EDIT_TASKS].map(movesHotFreely)).toEqual([true, true, true])
    expect(movesHotFreely(person('admin', { isAdmin: true }))).toBe(true)
  })

  it('is not an author, nor other rights', () => {
    expect([AUTHOR, PROFILE_ONLY].map(movesHotFreely)).toEqual([false, false])
  })
})

describe('canReplaceHot', () => {
  it('lets the owner and the holders of right 9 or 11 take the flag off someone else’s task', () => {
    for (const viewer of [OWNER, SET_HOT, EDIT_TASKS]) expect(canReplaceHot(hotLimit, viewer, lookup, viewer.id)).toBe(true)
  })

  it('lets an author do it only when the other task is theirs too', () => {
    expect(canReplaceHot(hotLimit, AUTHOR, lookup, AUTHOR.id)).toBe(false)
    expect(canReplaceHot(hotLimit, OTHER_AUTHOR, lookup, OTHER_AUTHOR.id)).toBe(true)
    // Not the author of this task: the flag is not theirs to set.
    expect(canReplaceHot(hotLimit, OTHER_AUTHOR, lookup, AUTHOR.id)).toBe(false)
  })

  it('does not count other rights, and only answers a hot_limit error', () => {
    expect(canReplaceHot(hotLimit, PROFILE_ONLY, lookup, PROFILE_ONLY.id)).toBe(false)
    expect(canReplaceHot(new ApiRequestError(409, { error: 'conflict' }), OWNER, lookup, OWNER.id)).toBe(false)
    expect(canReplaceHot(hotLimit, undefined, lookup, OWNER.id)).toBe(false)
  })
})

describe('canAskHot', () => {
  it('offers the author of this task a request to the author of the hot one', () => {
    expect(canAskHot(hotLimit, AUTHOR, AUTHOR.id)).toBe(true)
    expect(canAskHot(hotLimit, PROFILE_ONLY, PROFILE_ONLY.id)).toBe(true)
  })

  it('does not, to those who replace it at once', () => {
    for (const viewer of [OWNER, SET_HOT, EDIT_TASKS]) expect(canAskHot(hotLimit, viewer, viewer.id)).toBe(false)
  })

  it('does not, to the author of the hot task, nor to someone who does not author this one', () => {
    expect(canAskHot(hotLimit, OTHER_AUTHOR, OTHER_AUTHOR.id)).toBe(false)
    expect(canAskHot(hotLimit, AUTHOR, OTHER_AUTHOR.id)).toBe(false)
  })
})

// The priority pencil and the levels of its editor, as the policy of the server lets each viewer use them.

const taskOf = (priority: Priority): Task => ({
  id: 'T-1',
  parentId: null,
  title: 'Задача',
  description: '',
  authorId: AUTHOR.id,
  responsibleId: 'resp',
  divisionScope: 'unspecified',
  divisionId: null,
  coexecutorIds: [],
  observerIds: [],
  status: 'in_progress',
  priority,
  dueDate: '2099-01-14',
  dueTime: null,
  startDate: null,
  requiresDocument: false,
  requireResultComment: false,
  resultComment: null,
  lastSubmittedAt: null,
  cancelled: false,
  createdAt: '2026-10-20T09:00:00.000Z',
  updatedAt: '2026-10-20T09:00:00.000Z',
  completedAt: null,
  seenAt: null,
  startedAt: null,
  declinedAt: null,
  declineComment: null,
  attachmentCount: 0,
  checklist: { done: 0, total: 0 },
  subtasks: { done: 0, total: 0 },
  commentCount: 0,
})
const org = buildOrg(
  [OWNER, AUTHOR, SET_HOT, EDIT_TASKS, PROFILE_ONLY, person('resp')].map((user) => ({
    id: user.id,
    role: user.role,
    managerId: user.role === 'owner' ? null : OWNER.id,
    disabled: false,
  })),
)
/** What the card offers `viewer` on a task with this priority: whether the pencil shows, and the levels in its editor. */
const pencil = (viewer: UserDto, priority: Priority) => {
  const task = taskOf(priority)
  const allowed = allowedActions(viewer, task, { org })
  return { shown: allowed.setPriority || allowed.setHot, levels: priorityChoices(task.priority, allowed) }
}

describe('priorityChoices', () => {
  it('gives the author, the owner and right 11 every level', () => {
    for (const viewer of [AUTHOR, OWNER, EDIT_TASKS]) {
      expect(pencil(viewer, 'medium'), viewer.id).toEqual({ shown: true, levels: ['low', 'medium', 'high', 'hot'] })
    }
  })

  it('gives right 9 alone the current level and «Горит», nothing else: the server refuses the rest', () => {
    expect(pencil(SET_HOT, 'medium')).toEqual({ shown: true, levels: ['medium', 'hot'] })
    expect(pencil(SET_HOT, 'low')).toEqual({ shown: true, levels: ['low', 'hot'] })
  })

  it('lets right 9 take the flag off a hot task: every level', () => {
    expect(pencil(SET_HOT, 'hot')).toEqual({ shown: true, levels: ['low', 'medium', 'high', 'hot'] })
  })

  it('shows no pencil to anyone else, and keeps the level a task has', () => {
    expect(pencil(PROFILE_ONLY, 'medium').shown).toBe(false)
    expect(priorityChoices('high', { setHot: false, setPriority: false })).toEqual(['high'])
    expect(priorityChoices('hot', { setHot: false, setPriority: false })).toEqual(['hot'])
  })
})
