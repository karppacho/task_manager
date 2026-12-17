import { describe, expect, it } from 'vitest'
import { ObserversInput } from './api'
import { allowedActions, canManageObservers, canSee, canUploadTaskFiles, checkTransition, isParticipant, participantIds } from './policy'
import { COMPANY_ORG, makeTask, person } from './testing'

const ctx = { org: COMPANY_ORG }
const observer = person('E3')
const task = makeTask({ authorId: 'M1', responsibleId: 'E1', coexecutorIds: [], observerIds: ['E3'] })

describe('direct task observation', () => {
  it('grants only direct task visibility, without executive participation', () => {
    expect(canSee(observer, task, ctx)).toBe(true)
    expect(isParticipant(observer.id, task)).toBe(false)
    expect(participantIds(task)).toEqual(['M1', 'E1'])
    expect(canSee(person('M2'), task, ctx)).toBe(false)
    expect(canSee(person('D2'), task, ctx)).toBe(false)
    expect(canSee(observer, makeTask({ ...task, id: 'child', parentId: task.id, observerIds: [] }), { ...ctx, parent: task })).toBe(false)
    expect(canSee(observer, makeTask({ ...task, observerIds: [] }), { ...ctx, subtaskParticipantIds: participantIds(task) })).toBe(false)
  })

  it('permits discussion and file reading without adding executable actions or task uploads', () => {
    const actions = allowedActions(observer, task, ctx)
    expect(Object.entries(actions).filter(([, value]) => value).map(([key]) => key)).toEqual(['comment'])
    expect(canUploadTaskFiles(observer, task, ctx)).toBe(false)
    for (const to of ['in_progress', 'done'] as const) expect(checkTransition(observer, task, to)).toEqual({ ok: false, code: 'forbidden' })
    expect(allowedActions(observer, { ...task, status: 'done' }, ctx).comment).toBe(false)
  })

  it('retains every existing capability when an executor, author, owner or admin also observes', () => {
    for (const actor of [person('M1'), person('E1'), person('O'), person('ADM')]) {
      const before = { ...task, observerIds: [] }
      const after = { ...task, observerIds: [actor.id] }
      expect(allowedActions(actor, after, ctx)).toEqual(allowedActions(actor, before, ctx))
      expect(canUploadTaskFiles(actor, after, ctx)).toBe(canUploadTaskFiles(actor, before, ctx))
    }
  })

  it('limits membership management to the actual author and owner of an open task', () => {
    expect(canManageObservers(person('M1'), task)).toBe(true)
    expect(canManageObservers(person('O'), task)).toBe(true)
    for (const actor of [person('E1'), observer, person('ADM'), { ...observer, rights: ['edit_tasks'] as const }]) {
      expect(canManageObservers(actor, task)).toBe(false)
    }
    expect(canManageObservers(person('M1'), { ...task, status: 'done' })).toBe(false)
  })

  it('validates bounded UUID input before it reaches SQL', () => {
    expect(ObserversInput.safeParse({ userIds: ['not-a-uuid'] }).success).toBe(false)
    expect(ObserversInput.safeParse({ userIds: Array(21).fill('00000000-0000-4000-8000-000000000001') }).success).toBe(false)
    expect(ObserversInput.parse({ userIds: [] })).toEqual({ userIds: [] })
  })
})
