import { describe, expect, it } from 'vitest'
import type { TaskAttentionDto } from '@task-manager/shared/model'
import { AttentionSnapshot, attentionFirst, attentionInTaskOrder, attentionListRows, attentionReason, type AttentionMap } from './model'

const event = (id: string, taskId = 'task'): TaskAttentionDto => ({ id, taskId, type: 'task_commented', actorId: 'actor', at: '2026-11-12T10:00:00Z', payload: { messageId: 'deleted-message' }, seenAt: null })
const map = (ids: string[]): AttentionMap => new Map(ids.map(id => [id, { taskId: id, unseenCount: 1, latest: event('event-' + id, id) }]))

describe('attention over an existing filtered/sorted result', () => {
  const rows = [
    { task: { id: 'read-technical', status: 'new' }, unit: 'technical' },
    { task: { id: 'unread-sales-early', status: 'in_progress' }, unit: 'sales' },
    { task: { id: 'unread-technical-late', status: 'new' }, unit: 'technical' },
    { task: { id: 'done', status: 'done' }, unit: 'technical' },
  ]
  it('globally lifts all departments, preserving the chosen sort and excluding tasks outside the result', () => {
    const attention = map(['unread-technical-late', 'filtered-out', 'unread-sales-early'])
    const ordered = attentionFirst(rows, attention)
    expect(ordered.map(v => v.task.id)).toEqual(['unread-sales-early', 'unread-technical-late', 'read-technical', 'done'])
    const groups = attentionListRows(ordered, attention, true)
    expect(groups.unseen.map(v => v.unit)).toEqual(['sales', 'technical'])
    expect(groups.open.map(v => v.task.id)).toEqual(['read-technical'])
    expect(groups.closed.map(v => v.task.id)).toEqual(['done'])
    expect(new Set([...groups.unseen, ...groups.open, ...groups.closed]).size).toBe(rows.length)
    expect(rows[0].task.id).toBe('read-technical')
  })
  it('does not expose finished tasks through unread-first, and releases acknowledged rows back to their department', () => {
    expect(attentionListRows(rows, map(['done']), false).unseen).toEqual([])
    const groups = attentionListRows(rows, map(['unread-technical-late']), true)
    expect(groups.open.map(v => v.task.id)).toContain('unread-sales-early')
  })
  it('only reorders within the column supplied by the caller', () => {
    expect(attentionFirst(rows.filter(v => v.task.status === 'new'), map(['unread-sales-early', 'unread-technical-late'])).map(v => v.task.id)).toEqual(['unread-technical-late', 'read-technical'])
  })
  it('keeps archived unread done in due/created order while leaving read completion order intact', () => {
    const row = (id: string, dueDate: string, createdAt: string, completedAt: string) => ({ task: { id, status: 'done', dueDate, createdAt, completedAt } })
    const a = row('unread-a', '2026-10-01', '2026-09-03', '2026-10-10')
    const b = row('unread-b', '2026-10-02', '2026-09-01', '2026-10-20')
    const c = row('read-c', '2026-10-03', '2026-08-01', '2026-10-30')
    const d = row('read-d', '2026-10-04', '2026-07-01', '2026-10-25')
    const rows = [a, b, c, d], attention = map(['unread-a', 'unread-b', 'not-shown'])
    const shown = [...rows].sort((a, b) => b.task.completedAt.localeCompare(a.task.completedAt))
    // The previous partition(shown) reproduced the completion order B,A inside unread, breaking both chosen sorts.
    expect(attentionFirst(shown, attention).map(row => row.task.id)).toEqual(['unread-b', 'unread-a', 'read-c', 'read-d'])
    for (const sorted of [[...rows].sort((a, b) => a.task.dueDate.localeCompare(b.task.dueDate)), [...rows].sort((a, b) => b.task.createdAt.localeCompare(a.task.createdAt))]) {
      expect(attentionInTaskOrder(shown, sorted, attention).map(row => row.task.id)).toEqual(['unread-a', 'unread-b', 'read-c', 'read-d'])
      expect(attentionInTaskOrder(shown, sorted, attention, true).map(row => row.task.id)).toEqual(['unread-a', 'unread-b'])
      expect(shown.map(row => row.task.id)).toEqual(['read-c', 'read-d', 'unread-b', 'unread-a'])
    }
    expect(attentionInTaskOrder([c], [a, c], attention, true)).toEqual([])
  })
})

describe('shown snapshot acknowledgement', () => {
  it('excludes a hidden row, an unseen page, a concurrent new event and an arbitrary ID', () => {
    const snapshot = new AttentionSnapshot()
    snapshot.add([event('shown'), event('below-viewport')])
    snapshot.show('shown'); snapshot.show('not-in-snapshot')
    expect(snapshot.begin()).toEqual(['shown'])
    snapshot.finish(['shown'], true)
    expect(snapshot.begin()).toEqual([])
    // A later page is only acknowledged after the user actually shows its row.
    snapshot.add([event('later-page')]); expect(snapshot.begin()).toEqual([])
    snapshot.show('below-viewport'); expect(snapshot.begin()).toEqual(['below-viewport'])
    expect(snapshot.events.has('concurrent-new')).toBe(false)
  })
  it('deduplicates overlap/double submissions and retries exactly the failed shown IDs', () => {
    const snapshot = new AttentionSnapshot(); snapshot.add([event('a'), event('a'), event('b')]); snapshot.show('a')
    const ids = snapshot.begin(); expect(snapshot.begin()).toEqual([])
    snapshot.finish(ids, false); expect(snapshot.begin()).toEqual(['a'])
    snapshot.finish(ids, true); expect(snapshot.begin()).toEqual([])
    expect(snapshot.events.size).toBe(2)
  })
  it('never quotes discussion payload, including deleted or edited messages', () => {
    const deleted = { ...event('deleted'), payload: { body: 'OLD SECRET', files: ['OLD FILE'] } }
    expect(attentionReason(deleted)).toBe('Добавил комментарий')
    expect(attentionReason({ type: 'task_submitted' })).toBe('Сдал на проверку')
  })
})
