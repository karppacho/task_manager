import { describe, expect, it } from 'vitest'
import type { TaskStatus } from '@task-manager/shared/model'
import { filterCancelledOnly } from './cancelledOnly'

const row = (id: string, status: TaskStatus, cancelled: boolean) => ({ id, task: { status, cancelled } })

describe('cancelled status refinement', () => {
  it('narrows both the permitted workspace and loaded archive without adding or changing rows', () => {
    const workspace = [row('accepted', 'done', false), row('cancelled', 'done', true), row('active', 'new', false)]
    const archive = [row('old-accepted', 'done', false), row('old-cancelled', 'done', true)]
    const permitted = [...workspace, ...archive]
    expect(filterCancelledOnly(permitted, true)).toEqual([workspace[1], archive[1]])
    expect(permitted).toEqual([...workspace, ...archive])
    expect(filterCancelledOnly([workspace[0], archive[0]], true)).toEqual([])
  })

  it('releases the refinement completely and does not turn an active task into a cancelled status', () => {
    const rows = [row('accepted', 'done', false), row('stale-flag', 'in_progress', true)]
    expect(filterCancelledOnly(rows, false)).toBe(rows)
    expect(filterCancelledOnly(rows, true)).toEqual([])
  })
})
