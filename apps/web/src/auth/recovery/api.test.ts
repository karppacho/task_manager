import { beforeEach, describe, expect, it, vi } from 'vitest'
import { InvalidRecoveryProof, recoveryApi } from './api'

const { request, onContentChange } = vi.hoisted(() => ({ request: vi.fn(async (..._args: unknown[]) => ({})), onContentChange: vi.fn(() => () => {}) }))
vi.mock('../../api/http', () => ({ request }))
vi.mock('../../personalData', () => ({ onContentChange }))
vi.mock('../../pwa/session', () => ({ sessionRevision: () => 'fixture-session' }))
beforeEach(() => vi.clearAllMocks())
const token = 'a'.repeat(43)

describe('recovery adapter uses the existing session-aware HTTP transport', () => {
  it('normalizes public email and uses POST body without account/delivery information', async () => {
    await recoveryApi.requestPassword('  ANNA@Example.invalid ')
    expect(request).toHaveBeenCalledExactlyOnceWith('POST', '/auth/password-recovery/request', { email: 'anna@example.invalid' })
  })
  it('keeps proof out of URL and puts exactly one factor in password confirmation body', async () => {
    await recoveryApi.inspectPassword(token)
    await recoveryApi.confirmPassword({ token, password: 'a-good-password', recoveryCode: ' backup ' })
    expect(request.mock.calls).toEqual([
      ['POST', '/auth/password-recovery/inspect', { token }],
      ['POST', '/auth/password-recovery/confirm', { token, password: 'a-good-password', recoveryCode: 'backup' }],
    ])
    expect(request.mock.calls.every(call => !String(call[1]).includes(token))).toBe(true)
  })
  it('rejects XOR violations rather than accidentally sending both factors', () => {
    expect(() => recoveryApi.confirmPassword({ token, password: 'a-good-password', code: '123456', recoveryCode: 'backup' })).toThrow()
    expect(() => recoveryApi.removeEmail({})).toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('maps malformed proof to a typed invalid-link error without network traffic', () => {
    expect(() => recoveryApi.inspectPassword('')).toThrow(InvalidRecoveryProof)
    expect(() => recoveryApi.confirmEmail('bad')).toThrow(InvalidRecoveryProof)
    expect(request).not.toHaveBeenCalled()
  })
  it('uses private own status and existing request/remove/confirm endpoints only', async () => {
    await recoveryApi.emailStatus()
    await recoveryApi.requestEmail({ email: ' NEW@example.invalid ', code: '123456' })
    await recoveryApi.removeEmail({ recoveryCode: 'backup' })
    await recoveryApi.confirmEmail(token)
    expect(request.mock.calls).toEqual([
      ['GET', '/auth/recovery-email'],
      ['POST', '/auth/recovery-email/request', { email: 'new@example.invalid', code: '123456' }],
      ['POST', '/auth/recovery-email/remove', { recoveryCode: 'backup' }],
      ['POST', '/auth/recovery-email/confirm', { token }],
    ])
  })
  it('enforces email length and never includes foreign target identifiers', () => {
    expect(() => recoveryApi.requestPassword('a'.repeat(255) + '@example.invalid')).toThrow()
    expect(() => recoveryApi.requestEmail({ email: 'own@example.invalid', code: '123456', userId: 'foreign' } as never)).toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('propagates invalidation without storing or sharing private payloads', () => {
    const listener = vi.fn(), source = {}, stop = recoveryApi.subscribe(listener)
    recoveryApi.changed(source); expect(listener).toHaveBeenCalledExactlyOnceWith(source)
    stop(); recoveryApi.changed({}); expect(listener).toHaveBeenCalledTimes(1)
    expect(onContentChange).toHaveBeenCalledTimes(1)
  })
})
