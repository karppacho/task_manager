import type { TaskEventDto } from '@task-manager/shared/model'
import { makeTask, COMPANY_ORG, person } from '../../../../../packages/shared/src/model/testing'
import { describe, expect, it } from 'vitest'
import { eventForObserver, relatedTaskIds } from './observer-projection'
import { contextFrom, keepVisible } from './repository'

const event = (type: string, payload: Record<string, unknown>): TaskEventDto => ({ id: 'event', actorId: 'actor', at: '2026-11-10T10:00:00Z', type, payload })

describe('observer projections', () => {
  it('removes hidden parent references, retaining user IDs, free text, current task and visible refs', () => {
    const completed = event('task_completed', { byParent: { id: 'hidden', title: 'Secret parent' }, comment: 'Keep text', responsibleId: 'person' })
    expect(relatedTaskIds(completed)).toEqual(['hidden'])
    expect(eventForObserver(completed, new Set(['own'])).payload).toEqual({ comment: 'Keep text', responsibleId: 'person' })
    expect(eventForObserver(completed, new Set(['hidden']))).toEqual(completed)
    expect(completed.payload.byParent).toEqual({ id: 'hidden', title: 'Secret parent' })
  })

  it('redacts only the hidden side of a structured hot request', () => {
    const request = event('hot_requested', { taskId: 'own', askingTitle: 'Own', holderTaskId: 'hidden', holderTitle: 'Secret', requestedBy: 'person', requestId: 'opaque', comment: 'Keep' })
    expect(eventForObserver(request, new Set(['own'])).payload).toEqual({ taskId: 'own', askingTitle: 'Own', requestedBy: 'person', requestId: 'opaque', comment: 'Keep' })
    expect(eventForObserver(request, new Set(['hidden'])).payload).toEqual({ holderTaskId: 'hidden', holderTitle: 'Secret', requestedBy: 'person', requestId: 'opaque', comment: 'Keep' })
    expect(eventForObserver(event('task_updated', request.payload), new Set())).toEqual(event('task_updated', request.payload))
  })

  it('counts only explicitly accessible children, while preserving legacy counters', () => {
    const parent = makeTask({ id: 'parent', authorId: 'M1', responsibleId: 'E1', coexecutorIds: [], observerIds: ['E3'], subtasks: { total: 2, done: 1 } })
    const visible = makeTask({ ...parent, id: 'visible', parentId: parent.id, status: 'done' })
    const hidden = makeTask({ ...parent, id: 'hidden', parentId: parent.id, observerIds: [] })
    const observed = keepVisible(person('E3'), [parent, visible, hidden], COMPANY_ORG)
    const projection = { reviewRequired: true, viewerActions: expect.any(Object) }
    expect(observed).toEqual([
      { ...parent, ...projection, subtasks: { total: 1, done: 1 } },
      { ...visible, ...projection, subtasks: { total: 0, done: 0 } },
    ])
    const grantedActions = observed.map(task => Object.entries(task.viewerActions!)
      .filter(([, granted]) => granted)
      .map(([name]) => name))
    expect(grantedActions).toEqual([['comment'], []])
    expect(keepVisible(person('E3'), [parent, hidden], COMPANY_ORG)).toEqual([
      { ...observed[0], subtasks: { total: 0, done: 0 } },
    ])
    expect(keepVisible(person('M1'), [parent, visible, hidden], COMPANY_ORG)[0]!.subtasks).toEqual({ total: 2, done: 1 })
    expect(contextFrom(parent, new Map(), [hidden], COMPANY_ORG).subtaskParticipantIds).not.toContain('E3')
  })

  it('projects hot-replacement references by current visibility without rewriting the saved event', () => {
    const replacement = event('task_updated', { replacedForTaskId: 'other', replacedForTitle: 'Secret replacement',
      changes: { priority: { from: 'hot', to: 'high' } }, comment: 'Keep text' })
    expect(relatedTaskIds(replacement)).toEqual(['other'])
    expect(eventForObserver(replacement, new Set()).payload).toEqual({ changes: replacement.payload.changes, comment: 'Keep text' })
    expect(eventForObserver(replacement, new Set(['other']))).toEqual(replacement)
    expect(replacement.payload).toHaveProperty('replacedForTitle', 'Secret replacement')
  })

  it('withholds legacy replacement titles without a verifiable task reference', () => {
    for (const replacedForTaskId of [undefined, null, 42]) {
      const replacement = event('task_updated', { replacedForTaskId, replacedForTitle: 'Unverifiable', changes: {} })
      expect(relatedTaskIds(replacement)).toEqual([])
      expect(eventForObserver(replacement, new Set()).payload).toEqual({ changes: {} })
    }
  })
})
