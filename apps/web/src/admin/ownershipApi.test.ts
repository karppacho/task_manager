import { beforeEach, describe, expect, it, vi } from 'vitest'
import { annaId, company } from './ownershipTestSupport'
const mocks = vi.hoisted(() => ({ request: vi.fn(), me: vi.fn(), directory: vi.fn(), card: vi.fn() }))
vi.mock('../api', () => ({ DEMO: false }))
vi.mock('../api/http', () => ({ request: mocks.request }))
vi.mock('../api/server', () => ({ serverApi: { me: mocks.me, directory: mocks.directory }, peopleApi: { card: mocks.card } }))
import { ownershipApi } from './ownershipApi'

describe('ownership HTTP adapter', () => {
  beforeEach(() => vi.clearAllMocks())
  it('sends the exact existing preview and confirm contracts without an extra password or checkbox field', async () => {
    await ownershipApi.preview(annaId)
    expect(mocks.request).toHaveBeenLastCalledWith('POST', '/admin/ownership/preview', { targetUserId: annaId })
    await ownershipApi.confirm({ targetUserId: annaId, previewToken: 'bound-proof', code: '123456' })
    expect(mocks.request).toHaveBeenLastCalledWith('POST', '/admin/ownership/confirm', { targetUserId: annaId, previewToken: 'bound-proof', code: '123456' })
    await ownershipApi.confirm({ targetUserId: annaId, previewToken: 'bound-proof', recoveryCode: ' DEMO-0001 ' })
    expect(mocks.request).toHaveBeenLastCalledWith('POST', '/admin/ownership/confirm', { targetUserId: annaId, previewToken: 'bound-proof', recoveryCode: 'DEMO-0001' })
  })
  it('rejects mixed factors before a network request', () => {
    expect(() => ownershipApi.confirm({ targetUserId: annaId, previewToken: 'proof', code: '123456', recoveryCode: 'DEMO-0001' })).toThrow()
    expect(mocks.request).not.toHaveBeenCalled()
  })
  it('uses current session and its own sign-in readiness rather than the recipient readiness', async () => {
    const users = company(); mocks.me.mockResolvedValue({ me: users[0] }); mocks.directory.mockResolvedValue({ users }); mocks.card.mockResolvedValue({ signInSet: false })
    expect(await ownershipApi.context()).toMatchObject({ viewer: users[0], users, signInSet: false })
    expect(mocks.card).toHaveBeenCalledExactlyOnceWith(users[0]!.id)
  })
})
