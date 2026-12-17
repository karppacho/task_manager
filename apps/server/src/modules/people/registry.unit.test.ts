import type { AdminRight, UserDto } from '@task-manager/shared/model'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '../../db/client'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { loadUserDtos } from '../org/org'
import { loadAdminUsers, peopleSignInState } from './registry'

vi.mock('../admin/guards', () => ({ currentActor: vi.fn() }))
vi.mock('../org/locks', () => ({ lockStructure: vi.fn() }))
vi.mock(import('../org/org'), async (original) => ({ ...await original(), loadUserDtos: vi.fn() }))

const actor = { id: 'viewer', role: 'member' as const, isAdmin: false, rights: [] as AdminRight[], sessionId: 'session' }
const from = vi.fn()
const select = vi.fn((_projection: unknown) => ({ from }))
const tx = { select } as unknown as Db
const transaction = vi.fn(async (read: (conn: Db) => Promise<unknown>) => read(tx))
const db = { transaction } as unknown as Db

describe('administrative employee registry batch read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(currentActor).mockResolvedValue({ ...actor, isAdmin: true })
    vi.mocked(loadUserDtos).mockResolvedValue([])
    from.mockResolvedValue([])
  })

  it.each([0, 1, 150])('uses two batch data reads for %i people, keeping directory order and flags', async (size) => {
    const people = Array.from({ length: size }, (_, index) => ({
      id: String(index), role: 'member', managerId: null, disabled: index % 2 === 1,
      lastLoginAt: index % 3 === 0 ? '2026-11-11T00:00:00.000Z' : null,
    })) as UserDto[]
    vi.mocked(loadUserDtos).mockResolvedValue(people)
    from.mockResolvedValue(people.map((person, index) => ({ id: person.id, set: index % 2 === 0 })).reverse())
    const result = await loadAdminUsers(db, actor)
    expect(result.users).toEqual(people.map((user, index) => ({ user, signInSet: index % 2 === 0 })))
    // No read-only transaction option: canonical browser validation acquires a user KEY SHARE lock.
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function))
    expect(lockStructure).toHaveBeenCalledExactlyOnceWith(tx, 'read')
    expect(currentActor).toHaveBeenCalledExactlyOnceWith(tx, actor)
    expect(loadUserDtos).toHaveBeenCalledExactlyOnceWith(tx)
    expect(select).toHaveBeenCalledTimes(1)
    expect(from).toHaveBeenCalledTimes(1)
    expect(vi.mocked(lockStructure).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(currentActor).mock.invocationCallOrder[0]!)
    expect(vi.mocked(currentActor).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(loadUserDtos).mock.invocationCallOrder[0]!)
  })

  it('retains contacts across directions while exposing reporting lines only within the viewer’s tree', async () => {
    const people = [
      { id: 'owner', role: 'owner', managerId: null },
      { id: 'direction', role: 'member', managerId: 'owner', isDirectionRoot: true },
      { id: actor.id, role: 'member', managerId: 'direction' },
      { id: 'colleague', role: 'member', managerId: actor.id },
      { id: 'outside', role: 'member', managerId: 'owner' },
    ] as UserDto[]
    vi.mocked(loadUserDtos).mockResolvedValue(people)
    const { users } = await loadAdminUsers(db, actor)
    expect(users.map(({user}) => [user.id, user.managerId])).toEqual([
      ['owner', null], ['direction', null], [actor.id, 'direction'], ['colleague', actor.id], ['outside', null],
    ])
  })

  it('selects only ids and a boolean expression, never password or second-factor values', async () => {
    from.mockResolvedValue([{ id: 'ready', set: true }, { id: 'pending', set: false }])
    expect(await peopleSignInState(tx)).toEqual(new Map([['ready', true], ['pending', false]]))
    const projection = select.mock.calls[0]![0] as unknown as { id: unknown; set: Parameters<PgDialect['sqlToQuery']>[0] }
    expect(Object.keys(projection).sort()).toEqual(['id', 'set'])
    const query = new PgDialect().sqlToQuery(projection.set)
    expect(query.sql).toBe('"users"."password_hash" IS NOT NULL AND "users"."totp_enabled"')
    expect(query.params).toEqual([])
  })

  it('rejects captured admin privileges when the current actor has lost them, before data reads', async () => {
    vi.mocked(currentActor).mockResolvedValue(actor)
    await expect(loadAdminUsers(db, { ...actor, isAdmin: true, rights: ['grant_rights'] })).rejects.toMatchObject({ status: 403 })
    expect(loadUserDtos).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
  })

  it('does not read registry data when the canonical session check refuses an old browser actor', async () => {
    vi.mocked(currentActor).mockRejectedValue(Object.assign(new Error('unauthorized'), { status: 401 }))
    await expect(loadAdminUsers(db, actor)).rejects.toMatchObject({ status: 401 })
    expect(loadUserDtos).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
  })
})
