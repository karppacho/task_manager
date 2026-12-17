import { describe, expect, it } from 'vitest'
import type { UserDto } from '@task-manager/shared/model'
import { inDuePeriod, inTaskScope, taskCategory } from './navigationTasks'

const users = new Map([['owner', { id: 'owner', role: 'owner' } as UserDto], ['member', { id: 'member', role: 'member' } as UserDto]])
describe('navigation tasks slices', () => {
  it('keeps self-authored execution with coexecutors in My tasks; author or executor alone is insufficient', () => {
    const self = { authorId: 'me', responsibleId: 'me', coexecutorIds: ['colleague'], observerIds: ['observer'] }
    expect(inTaskScope(self, 'me', 'my')).toBe(true)
    expect(inTaskScope({ authorId: 'me', responsibleId: 'other' }, 'me', 'my')).toBe(false)
    expect(inTaskScope({ authorId: 'other', responsibleId: 'me' }, 'me', 'my')).toBe(false)
    expect(inTaskScope({ authorId: 'other', responsibleId: 'other' }, 'me', 'tasks')).toBe(true)
  })
  it('assigns exactly one category with unique executors ahead of owner authorship', () => {
    expect(taskCategory({ authorId: 'owner', responsibleId: 'member', coexecutorIds: ['member', 'member'] }, users)).toBe('from_owner')
    expect(taskCategory({ authorId: 'owner', responsibleId: 'member', coexecutorIds: ['helper', 'helper'] }, users)).toBe('common')
    expect(taskCategory({ authorId: 'member', responsibleId: 'member', coexecutorIds: [] }, users)).toBe('from_colleagues')
    const observed = { authorId: 'owner', responsibleId: 'member', coexecutorIds: [], observerIds: ['observer', 'secondObserver'] }
    expect(taskCategory(observed, users)).toBe('from_owner')
  })
  it('preserves missing deadlines without bounds, excludes them with a range, includes both bounds', () => {
    expect(inDuePeriod(null, '', '')).toBe(true)
    expect(inDuePeriod(null, '2026-11-01', '')).toBe(false)
    expect(inDuePeriod('2026-11-01', '2026-11-01', '2026-11-30')).toBe(true)
    expect(inDuePeriod('2026-11-30', '2026-11-01', '2026-11-30')).toBe(true)
    expect(inDuePeriod('2026-10-31', '2026-11-01', '2026-11-30')).toBe(false)
  })
})
