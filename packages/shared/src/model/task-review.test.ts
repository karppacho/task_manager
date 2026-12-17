import { describe, expect, it } from 'vitest'
import { allowedActions, checkTransition } from './policy'
import { CreateTaskInput, TransitionInput, UpdateTaskInput } from './schemas'
import { ACTORS, FLAT_ORG, makeTask, owner, type ActorName } from './testing'
import {
  AcceptTaskResultInput, RequiredTaskResultComment, ReturnTaskResultInput, SubmitTaskResultInput,
  TASK_REVIEW_HISTORY_EVENTS, TaskAttentionAckInput,
} from './task-review'
import { ENABLED_TASK_STATUSES, TASK_STATUSES, type Actor } from './types'
import { isOverdue } from './dates'
import { busyCounts } from './workload'

const actors: [string, Actor][] = [
  ...Object.entries(ACTORS) as [ActorName, Actor][],
  ['administrator', { id: 'admin', role: 'member', isAdmin: true }],
]
const invalid = { ok: false, code: 'invalid_transition' }
const submissionEventId = '00000000-0000-4000-8000-000000000001'
const concurrentEventId = '00000000-0000-4000-8000-000000000002'

describe('review contract is enabled independently of its UI', () => {
  it('excludes submitted tasks from active workload and current overdue markers', () => {
    const task = makeTask({ status: 'review', dueDate: '2020-01-01' })
    const now = new Date('2026-11-11T12:00:00Z')
    expect(isOverdue(task, now)).toBe(false)
    expect(busyCounts([task], now).has(task.responsibleId)).toBe(false)
  })
  it('makes submitted tasks available to filters without changing transition validation', () => {
    expect(TASK_STATUSES).toEqual(['new', 'in_progress', 'review', 'done'])
    expect(ENABLED_TASK_STATUSES).toEqual(['new', 'in_progress', 'review', 'done'])
    expect(TransitionInput.safeParse({ to: 'review' }).success).toBe(true)
    for (const to of ENABLED_TASK_STATUSES) expect(TransitionInput.parse({ to })).toEqual({ to })
  })

  it.each(actors)('requires dedicated decisions on review while preserving cancellation for %s', (_, actor) => {
    const task = makeTask({ status: 'review' })
    const flags = allowedActions(actor, task, { org: FLAT_ORG })
    for (const to of TASK_STATUSES) {
      expect(checkTransition(actor, task, to)).toEqual(invalid)
      expect(checkTransition(actor, task, to, { cancelled: true, comment: 'Cancel' })).toEqual(
        to !== 'done' ? invalid : flags.cancel ? { ok: true } : { ok: false, code: 'forbidden' })
    }
    for (const status of ['new', 'in_progress'] as const) {
      expect(checkTransition(actor, makeTask({ status }), 'review')).toEqual(
        actor.id === makeTask().responsibleId ? { ok: true } : { ok: false, code: 'forbidden' })
    }
    expect(flags).toMatchObject({ complete: false, edit: false, changeDue: false, manageCoexecutors: false })
  })

  it.each([false, true])('keeps cancellation separate from child completion (cancelled=%s)', (cancelled) => {
    expect(checkTransition(owner, makeTask(), 'done', {
      cancelled, comment: 'Close', withSubtasks: true,
      subtasks: [makeTask({ id: 'child', parentId: 't1', status: 'review' })],
    })).toEqual(cancelled ? { ok: true } : { ok: false, code: 'forbidden' })
    expect(checkTransition(owner, makeTask(), 'done', {
      cancelled, comment: 'Close', withSubtasks: true,
      subtasks: [makeTask({ id: 'child', parentId: 't1', status: 'in_progress' })],
    })).toEqual(cancelled ? { ok: true } : { ok: false, code: 'forbidden' })
  })

  it('accepts the result requirement but keeps submission state and observers out of generic writes', () => {
    const reserved = { resultComment: 'Completed result', lastSubmittedAt: '2026-11-10T12:00:00Z', observerIds: ['observer'] }
    const created = CreateTaskInput.parse({ title: 'Task', responsibleId: 'resp', dueDate: '2026-11-10', requireResultComment: true, ...reserved })
    expect(created.requireResultComment).toBe(true)
    for (const key of Object.keys(reserved)) expect(created).not.toHaveProperty(key)
    expect(UpdateTaskInput.parse({ requireResultComment: true, ...reserved })).toEqual({ requireResultComment: true })
    expect(makeTask()).toMatchObject({ requireResultComment: false, resultComment: null, lastSubmittedAt: null, observerIds: [] })
  })
})

describe('reserved result and attention inputs', () => {
  it('counts a required result after trim and keeps the optional-result schema separate', () => {
    expect(RequiredTaskResultComment.parse('  1234567890  ')).toBe('1234567890')
    for (const value of ['', '          ', '  123456789  ', 'x'.repeat(10001)]) {
      expect(RequiredTaskResultComment.safeParse(value).success).toBe(false)
    }
    expect(SubmitTaskResultInput.parse({})).toEqual({})
    expect(SubmitTaskResultInput.parse({ resultComment: ' short ' })).toEqual({ resultComment: 'short' })
  })

  it('binds decisions to a submission and requires a nonblank return comment', () => {
    expect(AcceptTaskResultInput.parse({ submissionEventId })).toEqual({ submissionEventId })
    expect(ReturnTaskResultInput.parse({ submissionEventId, comment: ' fix ' })).toEqual({ submissionEventId, comment: 'fix' })
    expect(ReturnTaskResultInput.safeParse({ submissionEventId, comment: '   ' }).success).toBe(false)
    expect(AcceptTaskResultInput.safeParse({ submissionEventId: 'not-an-id' }).success).toBe(false)
  })

  it('acknowledges only explicit event IDs, never a whole task or a timestamp', () => {
    const shown = TaskAttentionAckInput.parse({ eventIds: [submissionEventId] })
    expect(shown.eventIds).not.toContain(concurrentEventId)
    for (const value of [{ taskId: 'task' }, { eventIds: [] }, { eventIds: ['bad'] }, { eventIds: [submissionEventId], before: '2026-11-10' }]) {
      expect(TaskAttentionAckInput.safeParse(value).success).toBe(false)
    }
  })

  it('provides submission and all decision types for complete review interval history', () => {
    expect(TASK_REVIEW_HISTORY_EVENTS).toEqual(['task_submitted', 'task_returned', 'task_completed', 'task_cancelled'])
  })
})
