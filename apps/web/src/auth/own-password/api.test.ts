import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ownPasswordApi, UnconfirmedOwnPasswordResult } from './api'

const { request, endSession, subscribe } = vi.hoisted(() => ({ request: vi.fn(), endSession: vi.fn(), subscribe: vi.fn(() => () => {}) }))
vi.mock('../../api/http', () => ({ request, ApiRequestError: class extends Error {} }))
vi.mock('../../pwa/session', () => ({ sessionEpoch: () => 'epoch-a', endSession }))
vi.mock('../recovery/api', () => ({ recoveryApi: { stamp: () => 'authority-a', subscribe, me: vi.fn() } }))
beforeEach(() => vi.clearAllMocks())

describe('own password HTTP adapter', () => {
  it('uses a protected own-password POST with a response callback and no target IDs or session-start endpoints', async () => {
    request.mockResolvedValueOnce({ passwordSet: true, totpEnabled: true }).mockResolvedValueOnce({ ok: true, reauthenticationRequired: true })
    expect(await ownPasswordApi.status()).toEqual({ passwordSet: true, totpEnabled: true })
    await ownPasswordApi.change({ currentPassword: 'old password', newPassword: 'new password', recoveryCode: ' backup ' })
    expect(request.mock.calls).toEqual([
      ['GET', '/auth/own-password'],
      ['POST', '/auth/own-password', { currentPassword: 'old password', newPassword: 'new password', recoveryCode: 'backup' }, { onResponse: expect.any(Function) }],
    ])
    expect(endSession).not.toHaveBeenCalled()
  })
  it('validates and publishes the result from the transport callback before change returns', async () => {
    const result = { ok: true as const, reauthenticationRequired: true as const }
    const confirmed = vi.fn()
    request.mockImplementation(async (_method, _path, _body, options) => {
      options.onResponse(result)
      expect(confirmed).toHaveBeenCalledExactlyOnceWith(result)
      return result
    })
    await ownPasswordApi.change({ currentPassword: 'old', newPassword: 'a new password' }, confirmed)
    expect(confirmed).toHaveBeenCalledOnce()
  })
  it.each([null, undefined, {}, { ok: true }, { ok: true, reauthenticationRequired: false }, { ok: true, reauthenticationRequired: true, me: {} }])('rejects unconfirmed success %j', async answer => {
    request.mockResolvedValue(answer)
    await expect(ownPasswordApi.change({ currentPassword: 'old', newPassword: 'a new password' })).rejects.toBeInstanceOf(UnconfirmedOwnPasswordResult)
    expect(endSession).not.toHaveBeenCalled()
  })
  it('rejects malformed status, both factors and a foreign target', async () => {
    request.mockResolvedValue({ passwordSet: 'yes', totpEnabled: true })
    await expect(ownPasswordApi.status()).rejects.toBeInstanceOf(UnconfirmedOwnPasswordResult)
    request.mockClear()
    await expect(ownPasswordApi.change({ currentPassword: 'old', newPassword: 'new', code: '123456', recoveryCode: 'backup' } as never)).rejects.toThrow()
    await expect(ownPasswordApi.change({ currentPassword: 'old', newPassword: 'new', userId: 'foreign' } as never)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('propagates rejection and ends only the explicitly captured epoch when asked', async () => {
    const error = new Error('network')
    request.mockRejectedValue(error)
    await expect(ownPasswordApi.change({ currentPassword: 'old', newPassword: 'a new password' })).rejects.toBe(error)
    expect(endSession).not.toHaveBeenCalled()
    ownPasswordApi.end('captured-epoch')
    expect(endSession).toHaveBeenCalledExactlyOnceWith(false, true, 'captured-epoch')
    expect(ownPasswordApi.stamp()).toBe('authority-a')
    expect(ownPasswordApi.epoch()).toBe('epoch-a')
  })
})
