import { beforeEach, describe, expect, it, vi } from 'vitest'
import { company, ownerId, annaId } from './ownershipTestSupport'
const mocks = vi.hoisted(() => ({ request: vi.fn(), me: vi.fn(), reinvite: vi.fn(), passwordLink: vi.fn(), disable: vi.fn(), update: vi.fn(), invite: vi.fn() }))
vi.mock('../api', () => ({ DEMO: false }))
vi.mock('../api/http', async original => { const actual = await original<typeof import('../api/http')>(); return { ...actual, request: mocks.request } })
vi.mock('../api/server', () => ({ serverApi: { me: mocks.me }, peopleApi: mocks }))
import { usersAccessApi } from './usersAccessApi'
describe('administrative registry HTTP adapter', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.me.mockResolvedValue({ me: company()[0] }); mocks.request.mockResolvedValue({ users: [] }) })
  it('reads only the existing admin registry and pending invites after revalidating the session', async () => {
    await usersAccessApi.read(ownerId)
    expect(mocks.me).toHaveBeenCalledTimes(1)
    expect(mocks.request.mock.calls).toEqual([['GET', '/admin/users'], ['GET', '/invites']])
  })
  it('does not load invitations merely because a delegated right opens the admin section', async () => {
    mocks.me.mockResolvedValue({ me: { ...company()[1]!, rights: ['block'], isAdmin: false } })
    await usersAccessApi.read(annaId)
    expect(mocks.request.mock.calls).toEqual([['GET', '/admin/users']])
  })
  it('rejects a changed identity or removed section access before loading privileged rows', async () => {
    await expect(usersAccessApi.read(annaId)).rejects.toThrow()
    mocks.me.mockResolvedValue({ me: { ...company()[0]!, role: 'member', isAdmin: false } })
    await expect(usersAccessApi.read(ownerId)).rejects.toThrow()
    expect(mocks.request).not.toHaveBeenCalled()
  })
  it('sends web-session revocation separately and revokes the exact pending id', async () => {
    await usersAccessApi.execute({ action: 'sessions', userId: 'user/one' })
    await usersAccessApi.execute({ action: 'revoke', userId: ownerId, inviteId: 'invite/one' })
    expect(mocks.request.mock.calls).toEqual([['POST', '/users/user%2Fone/revoke-sessions'], ['DELETE', '/invites/invite%2Fone']])
    expect(mocks.reinvite).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled()
  })
  it('reuses account APIs and never implements a new ownership/password endpoint', async () => {
    await usersAccessApi.execute({ action: 'reset', userId: annaId }); await usersAccessApi.execute({ action: 'password', userId: annaId }); await usersAccessApi.execute({ action: 'grant', userId: annaId })
    expect(mocks.reinvite).toHaveBeenCalledExactlyOnceWith(annaId)
    expect(mocks.passwordLink).toHaveBeenCalledExactlyOnceWith(annaId)
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(annaId, { isAdmin: true })
    await expect(usersAccessApi.execute({ action: 'ownership', userId: annaId })).rejects.toThrow('отдельного подтверждения')
  })
})
