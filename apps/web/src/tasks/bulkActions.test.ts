import { describe, expect, it } from 'vitest'
import type { Actor, Task, TaskDetailsDto } from '@task-manager/shared/model'
import { makeTask } from '../../../../packages/shared/src/model/testing'
import { bulkDetailsReason, bulkSubmissionReason, bulkTaskReason } from './bulkActions'

const responsible: Actor = { id: 'responsible', role: 'member', isAdmin: false }
const author: Actor = { id: 'author', role: 'member', isAdmin: false }
const owner: Actor = { id: 'owner', role: 'owner', isAdmin: false }
const task = (patch: Partial<Task> = {}) => makeTask({ authorId: author.id, responsibleId: responsible.id, status: 'new', declinedAt: null, ...patch })
const details = (patch: Partial<Task> = {}, options: Partial<TaskDetailsDto> = {}): TaskDetailsDto => ({
  task: task(patch), subtasks: [], allowedActions: { start: true, complete: true, acceptResult: true },
  currentSubmission: { eventId: 'shown-submission', submittedAt: '2026-11-17T10:00:00Z' }, ...options,
} as TaskDetailsDto)

describe('bulk task eligibility keeps individual permissions', () => {
  it.each(['new', 'in_progress', 'review', 'done'] as const)('only offers start from new, not %s otherwise', status => {
    expect(bulkTaskReason('start', task({ status }), responsible) === null).toBe(status === 'new')
  })
  it.each(['new', 'in_progress', 'review', 'done'] as const)('only submits active tasks: %s', status => {
    expect(bulkTaskReason('submit', task({ status }), responsible) === null).toBe(status === 'new' || status === 'in_progress')
  })
  it.each([author, owner, { id: 'admin', role: 'member', isAdmin: true } as Actor, { id: 'observer', role: 'member' } as Actor])('does not grant executive actions to $id', actor => {
    expect(bulkTaskReason('start', task({ observerIds: ['observer'], coexecutorIds: ['admin'] }), actor)).not.toBeNull()
    expect(bulkTaskReason('submit', task(), actor)).not.toBeNull()
  })
  it('does not allow a declined responsible to take or submit the task', () => {
    const declined = task({ declinedAt: new Date().toISOString() })
    expect(bulkTaskReason('start', declined, responsible)).not.toBeNull()
    expect(bulkTaskReason('submit', declined, responsible)).not.toBeNull()
  })
  it('accepts review only for the author or owner, not an administrator or coexecutor', () => {
    const review = task({ status: 'review' })
    expect(bulkTaskReason('accept', review, author)).toBeNull()
    expect(bulkTaskReason('accept', review, owner)).toBeNull()
    expect(bulkTaskReason('accept', review, { id: 'admin', role: 'member', isAdmin: true })).not.toBeNull()
    expect(bulkTaskReason('accept', review, responsible)).not.toBeNull()
    expect(bulkTaskReason('accept', task({ status: 'done' }), author)).not.toBeNull()
  })
  it('allows self task submission without inventing a separate review stage', () => {
    expect(bulkTaskReason('submit', task({ authorId: responsible.id }), responsible)).toBeNull()
  })
})

describe('fresh details and per-task submission inputs', () => {
  it('does not let a document requirement block opening the submission form', () => {
    expect(bulkDetailsReason('submit', details({ requiresDocument: true, attachmentCount: 0 }))).toBeNull()
  })
  it('requires an attached or pending document at confirmation', () => {
    const missing = details({ requiresDocument: true, attachmentCount: 0 })
    expect(bulkSubmissionReason(missing, '')).toContain('документ')
    expect(bulkSubmissionReason(missing, '', true)).toBeNull()
    expect(bulkSubmissionReason(details({ requiresDocument: true, attachmentCount: 1 }), '')).toBeNull()
  })
  it('checks required results after trim and rejects oversized optional text', () => {
    const required = details({ requireResultComment: true })
    expect(bulkSubmissionReason(required, '   123456789   ')).not.toBeNull()
    expect(bulkSubmissionReason(required, '  1234567890  ')).toBeNull()
    expect(bulkSubmissionReason(details(), 'x'.repeat(10001))).not.toBeNull()
  })
  it('never bypasses open children, including children awaiting review', () => {
    for (const status of ['new', 'in_progress', 'review'] as const) {
      const open = details({}, { subtasks: [task({ status })] })
      expect(bulkDetailsReason('submit', open)).toContain('подзадачи')
      expect(bulkDetailsReason('accept', { ...open, task: task({ status: 'review' }) })).toContain('подзадачи')
    }
    expect(bulkDetailsReason('submit', details({}, { subtasks: [task({ status: 'done' })] }))).toBeNull()
  })
  it('honours server permission changes and requires the shown submission identifier', () => {
    expect(bulkDetailsReason('submit', details({}, { allowedActions: { complete: false } as TaskDetailsDto['allowedActions'] }))).not.toBeNull()
    expect(bulkDetailsReason('accept', details({ status: 'review' }, { currentSubmission: null }))).not.toBeNull()
    expect(bulkDetailsReason('accept', details({ status: 'review' }))).toBeNull()
  })
})
