import { buildOrg } from '@task-manager/shared/model'
import { makeTask } from '../../../../../packages/shared/src/model/testing'
import { describe, expect, it } from 'vitest'
import { summarizeDay } from './summary'

describe('daily summary review exclusion', () => {
  it('leaves review out of overdue and retains completion delivery on actual acceptance day', () => {
    const org = buildOrg([])
    const summary = summarizeDay({ org, viewerId: 'viewer', viewerIsOwner: false, now: new Date('2026-10-20T12:00:00+03:00'),
      tasks: [
        makeTask({ id: 'review', status: 'review', dueDate: '2026-10-19', dueTime: null }),
        makeTask({ id: 'active', status: 'in_progress', dueDate: '2026-10-19', dueTime: null }),
        makeTask({ id: 'accepted', status: 'done', dueDate: '2026-10-19', completedAt: '2026-10-20T10:00:00+03:00', lastSubmittedAt: '2026-10-19T17:00:00+03:00' }),
      ] })
    expect(summary.overdue.map(task => task.id)).toEqual(['active'])
    expect(summary.completed.map(task => task.id)).toEqual(['accepted'])
  })
})
