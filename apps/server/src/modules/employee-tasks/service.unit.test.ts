import type { UserDto } from '@task-manager/shared/model'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTask } from '../../../../../packages/shared/src/model/testing'
import type { Db } from '../../db/client'
import { hasCurrentWebAccess } from '../auth/web-refresh'
import { loadUserDtos } from '../org/org'
import { loadRating } from '../rating/service'
import { loadActors } from '../rights/actor'
import { loadBareTasks } from '../tasks/repository'
import { readEmployeeTasks } from './service'

vi.mock('../auth/web-refresh', () => ({ hasCurrentWebAccess: vi.fn() }))
vi.mock('../org/org', () => ({ loadUserDtos: vi.fn() }))
vi.mock('../rating/service', () => ({ loadRating: vi.fn() }))
vi.mock('../rights/actor', () => ({ loadActors: vi.fn() }))
vi.mock('../tasks/repository', async (original) => ({ ...await original<typeof import('../tasks/repository')>(), loadBareTasks: vi.fn() }))

const NOW = new Date('2026-11-11T10:00:00Z')
const VIEWER = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const SESSION = '00000000-0000-4000-8000-000000000003'
const actor = { id: VIEWER, role: 'member' as const, isAdmin: false, rights: [], sessionId: SESSION }
const tx = {} as Db
const transaction = vi.fn(async (read: (conn: Db) => Promise<unknown>) => read(tx))
const db = { transaction } as unknown as Db

describe('employee tasks single-snapshot read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(loadActors).mockResolvedValue(new Map([[VIEWER, actor]]))
    vi.mocked(hasCurrentWebAccess).mockResolvedValue(true)
    vi.mocked(loadUserDtos).mockResolvedValue([
      { id: VIEWER, role: 'member', managerId: null, disabled: false },
      { id: OTHER, role: 'member', managerId: null, disabled: true },
    ] as UserDto[])
    vi.mocked(loadBareTasks).mockResolvedValue([makeTask({ id: 'visible', authorId: VIEWER, responsibleId: OTHER, coexecutorIds: [] })])
    vi.mocked(loadRating).mockResolvedValue({ period: 'week', from: '2026-11-09', to: '2026-11-13',
      rows: [{ userId: VIEWER, points: 0, place: 1, done: 0, doneOnTime: 0 },
        { userId: OTHER, points: -5, place: 2, done: 0, doneOnTime: 0 }], noTasks: [] })
  })

  it('uses one transaction and one rating calculation regardless of batch size, projects only score/place', async () => {
    const result = await readEmployeeTasks(db, actor, { state: 'active' }, NOW)
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' })
    for (const read of [loadActors, hasCurrentWebAccess, loadUserDtos, loadBareTasks, loadRating]) {
      expect(read).toHaveBeenCalledTimes(1)
      expect(vi.mocked(read).mock.calls[0]![0]).toBe(tx)
    }
    expect(loadRating).toHaveBeenCalledWith(tx, 'week', undefined, NOW, new Set([VIEWER, OTHER]))
    expect(result.employees.map((row) => row.weeklyRating)).toEqual([{ score: 0, place: 1 }, { score: -5, place: 2 }])
    expect(result.employees.map((row) => row.employeeId)).toEqual([VIEWER, OTHER])
    expect(JSON.stringify(result)).not.toMatch(/disabled|adminRights|doneOnTime|pulse/)
  })

  it('limits weekly ranking to the viewer’s direction even when requesting an employee from outside it', async () => {
    const rootId = '00000000-0000-4000-8000-000000000004'
    vi.mocked(loadUserDtos).mockResolvedValue([
      { id: rootId, role: 'member', managerId: null, isDirectionRoot: true, disabled: false },
      { id: VIEWER, role: 'member', managerId: rootId, disabled: false },
      { id: OTHER, role: 'member', managerId: null, disabled: false },
    ] as UserDto[])
    vi.mocked(loadRating).mockResolvedValue({ period: 'week', from: '', to: '', rows: [], noTasks: [] })
    const result = await readEmployeeTasks(db, actor, { employeeIds: [OTHER], state: 'active' }, NOW)
    expect(loadRating).toHaveBeenCalledExactlyOnceWith(tx, 'week', undefined, NOW, new Set([rootId, VIEWER]))
    expect(result.employees.map(row => [row.employeeId, row.weeklyRating])).toEqual([[OTHER, null]])
  })

  it('keeps a missing ranked row null and deduplicates requested employees', async () => {
    vi.mocked(loadRating).mockResolvedValue({ period: 'week', from: '', to: '', rows: [], noTasks: [VIEWER] })
    const result = await readEmployeeTasks(db, actor, { employeeIds: [VIEWER, VIEWER], state: 'review' }, NOW)
    expect(result.employees).toHaveLength(1)
    expect(result.employees[0]!.weeklyRating).toBeNull()
    expect(result.personal.activeTaskIds).toEqual(['visible'])
  })

  it('rejects the whole batch for an unknown ID before reading tasks or rating', async () => {
    await expect(readEmployeeTasks(db, actor, { employeeIds: [SESSION, VIEWER], state: 'active' }, NOW)).rejects.toMatchObject({ status: 404 })
    expect(loadBareTasks).not.toHaveBeenCalled()
    expect(loadRating).not.toHaveBeenCalled()
  })

  it('rejects revoked browser credentials and explicitly undefined session IDs', async () => {
    vi.mocked(hasCurrentWebAccess).mockResolvedValue(false)
    await expect(readEmployeeTasks(db, actor, { state: 'active' }, NOW)).rejects.toMatchObject({ status: 401 })
    await expect(readEmployeeTasks(db, { ...actor, sessionId: undefined }, { state: 'active' }, NOW)).rejects.toMatchObject({ status: 401 })
    expect(loadBareTasks).not.toHaveBeenCalled()
  })

  it('uses current effective rights instead of captured request rights', async () => {
    vi.mocked(loadBareTasks).mockResolvedValue([makeTask({ id: 'hidden', authorId: OTHER, responsibleId: OTHER, coexecutorIds: [] })])
    const result = await readEmployeeTasks(db, { ...actor, rights: ['see_all_tasks'] }, { state: 'active' }, NOW)
    expect(result.team.summary.active).toBe(0)
  })
})
