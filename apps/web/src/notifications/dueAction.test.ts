import { describe, expect, it } from 'vitest'
import { allowedActions, buildOrg, type NotificationDto, type Task, type TaskDetailsDto, type UserDto } from '@task-manager/shared/model'
import { dueDecisionAllowed, exactDueRequest } from './dueAction'

const task: Task = {
  id: 'task', title: 'Задача', description: '', authorId: 'author', responsibleId: 'responsible', parentId: null,
  coexecutorIds: [], observerIds: ['observer'], status: 'in_progress', priority: 'medium', dueDate: '2026-11-12', dueTime: null,
  divisionScope: 'unspecified', divisionId: null, startDate: null, attachmentCount: 0, requiresDocument: false, requireResultComment: false,
  resultComment: null, lastSubmittedAt: null, cancelled: false, createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-12T10:00:00Z',
  completedAt: null, seenAt: null, startedAt: null, declinedAt: null, declineComment: null,
  checklist: { done: 0, total: 0 }, subtasks: { done: 0, total: 0 }, commentCount: 0,
}
const item = { kind: 'due_request', taskId: 'task', dueRequestId: 'request-a' } as NotificationDto
const details = (viewer: UserDto): TaskDetailsDto => ({ task, pendingDueRequest: { id: 'request-a', taskId: 'task', requestedBy: 'previous-responsible', newDueDate: '2026-11-15', newDueTime: null, state: 'pending', createdAt: '2026-11-12T10:00:00Z', reason: 'reason' }, allowedActions: allowedActions(viewer, task, { org: buildOrg([viewer]) }) } as TaskDetailsDto)
const user = (id: string, role: UserDto['role'] = 'member', rights: UserDto['rights'] = []): UserDto => ({ id, role, rights, managerId: null, isAdmin: id === 'plain-admin' } as UserDto)

describe('notification due request identity and existing policy', () => {
  it('matches only the exact task/request reference, never the coalesced or legacy body', () => {
    const fresh = details(user('author'))
    expect(exactDueRequest(item, fresh)?.id).toBe('request-a')
    expect(exactDueRequest({ ...item, dueRequestId: undefined }, fresh)).toBeNull()
    expect(exactDueRequest({ ...item, dueRequestId: 'request-old' }, fresh)).toBeNull()
    expect(exactDueRequest({ ...item, taskId: 'another-task' }, fresh)).toBeNull()
    expect(exactDueRequest(item, { ...fresh, pendingDueRequest: { ...fresh.pendingDueRequest!, id: 'new-pending' } })).toBeNull()
    expect(exactDueRequest(item, { ...fresh, pendingDueRequest: null })).toBeNull()
  })
  it('keeps a pending request actionable after manual deadline/responsible changes, using fresh labels', () => {
    const fresh = details(user('author')); fresh.task = { ...task, dueDate: '2026-11-14', responsibleId: 'new-person' }
    expect(exactDueRequest(item, fresh)?.requestedBy).toBe('previous-responsible')
    expect(dueDecisionAllowed(fresh, true)).toBe(true)
    expect(fresh.task.dueDate).toBe('2026-11-14')
  })
  it.each([user('author'), user('owner', 'owner'), user('editor', 'member', ['edit_tasks']), user('plain-admin')])('allows existing author/owner/effective-right11 policy: $id', viewer => {
    expect(dueDecisionAllowed(details(viewer), false)).toBe(true)
    expect(dueDecisionAllowed(details(viewer), true)).toBe(true)
  })
  it.each([user('observer'), user('responsible')])('does not grant decision merely through participation: $id', viewer => {
    expect(dueDecisionAllowed(details(viewer), false)).toBe(false)
  })
  it('requires changeDue for approve and blocks done/review even with stale allowedActions', () => {
    const fresh = details(user('author')); fresh.allowedActions = { ...fresh.allowedActions, changeDue: false }
    expect(dueDecisionAllowed(fresh, false)).toBe(true); expect(dueDecisionAllowed(fresh, true)).toBe(false)
    for (const status of ['review', 'done'] as const) expect(dueDecisionAllowed({ ...fresh, task: { ...fresh.task, status } }, false)).toBe(false)
  })
})
