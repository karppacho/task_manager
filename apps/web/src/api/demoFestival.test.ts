import { describe, expect, it } from 'vitest'
import { periodPreset, responsibleIdsOf } from '@task-manager/shared/model'
import { personalReviewQueue } from '../components/reviewQueue'
import { buildLookup, canViewerSee } from '../workspace'
import { demoPulseForPeriod, demoRating } from '../pulse/demo'
import { festivalWorkspace } from './demoFestival'
import { demoMessages, demoRooms } from './demoMessages'
import { mockApi } from './mock'

describe('festival demo', () => {
  const today = '2028-02-29'
  const state = festivalWorkspace(today)
  const people = new Set(state.users.map(user => user.id))

  it('gives each role a personal plan and keeps the owner’s board and review queue populated', () => {
    const lookup = buildLookup(state, new Date(today + 'T09:00:00Z'))
    expect(people.size).toBe(state.users.length)
    for (const user of state.users) {
      expect(user.email).toBeNull()
      expect(user.phone).toBeNull()
      if (user.managerId) expect(people.has(user.managerId)).toBe(true)
      expect(state.tasks.some(task => task.responsibleId === user.id && task.authorId === user.id &&
        task.status === 'in_progress' && canViewerSee(user, task, lookup))).toBe(true)
      expect(state.tasks.filter(task => task.priority === 'hot' && task.status !== 'done' &&
        responsibleIdsOf(task).includes(user.id)).length).toBeLessThanOrEqual(1)
    }
    const queue = personalReviewQueue(state.tasks, state.me, lookup, true)
    expect(queue.length).toBeGreaterThan(0)
    expect(queue.every(({ task }) => task.resultComment && task.lastSubmittedAt)).toBe(true)
    const board = state.tasks.filter(task => !task.parentId)
    expect(new Set(board.map(task => task.status))).toEqual(new Set(['new', 'in_progress', 'review', 'done']))
    expect(board.some(task => task.dueDate === today)).toBe(true)
    expect(board.some(task => task.status === 'in_progress' && task.dueDate! < today)).toBe(true)
    expect(board.some(task => task.dueDate! > today)).toBe(true)
    expect(festivalWorkspace('2029-01-01').tasks.find(task => task.id === 'T-101')?.dueDate).toBe('2029-01-01')
  })

  it('connects each counter, person and reply to a real entry in the fictional directory', () => {
    expect(new Set(state.tasks.map(task => task.id)).size).toBe(state.tasks.length)
    for (const task of state.tasks) {
      const ids = [task.authorId, ...responsibleIdsOf(task), ...task.observerIds, ...task.coexecutorIds]
      expect(ids.every(id => people.has(id))).toBe(true)
      if (task.parentId) expect(state.tasks.some(other => other.id === task.parentId && !other.parentId)).toBe(true)
      const children = state.tasks.filter(child => child.parentId === task.id)
      expect(task.subtasks).toEqual({ done: children.filter(child => child.status === 'done').length, total: children.length })
      expect(task.checklist.done).toBeLessThanOrEqual(task.checklist.total)
      const messages = demoMessages(task.id, today)
      expect(messages).toHaveLength(task.commentCount)
      for (const message of messages) {
        expect(ids).toContain(message.authorId)
        expect(Date.parse(message.createdAt)).toBeGreaterThanOrEqual(Date.parse(task.createdAt))
        expect(Date.parse(message.createdAt)).toBeLessThanOrEqual(Date.parse(task.updatedAt))
      }
    }
    for (const key of ['general', ...demoRooms.map(room => room.id)]) {
      const messages = demoMessages(key, today)
      expect(messages.length).toBeGreaterThan(1)
      expect(messages.every(message => message.authorId && people.has(message.authorId))).toBe(true)
    }
  })

  it('counts shared tasks once per responsible and uses the same history for results and ranking', async () => {
    const workspace = await mockApi.loadWorkspace()
    const now = new Date()
    const selection = periodPreset('last30', now)
    const { people: figures } = demoPulseForPeriod([...people], selection, now)
    const rating = demoRating(selection, now)
    expect(rating.rows.length).toBeGreaterThan(0)
    for (const row of figures) {
      const assigned = workspace.tasks.filter(task => responsibleIdsOf(task).includes(row.userId))
      expect(row.now.inWork).toBe(assigned.filter(task => task.status === 'in_progress').length)
      expect(row.now.review).toBe(assigned.filter(task => task.status === 'review').length)
      expect(row.now.waiting).toBe(assigned.filter(task => task.status === 'new').length)
      expect(rating.rows.find(person => person.userId === row.userId)?.done ?? 0).toBe(row.period.done)
    }
    const shared = workspace.tasks.find(task => responsibleIdsOf(task).length > 1)!
    const results = await mockApi.history({ responsibleId: responsibleIdsOf(shared)[1] })
    expect(results.matchingIds).toContain(shared.id)
  })
})
