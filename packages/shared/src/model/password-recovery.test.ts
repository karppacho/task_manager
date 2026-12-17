import { describe, expect, it } from 'vitest'
import { ConfirmPasswordRecoveryInput, InspectPasswordRecoveryInput, RequestPasswordRecoveryInput } from './password-recovery'

const token = 'A'.repeat(43)
describe('public password-recovery contracts', () => {
  it('normalizes only the requested address', () => {
    expect(RequestPasswordRecoveryInput.parse({ email: '  Mixed@Example.Test  ' })).toEqual({ email: 'mixed@example.test' })
    expect(RequestPasswordRecoveryInput.safeParse({ email: 'invalid' }).success).toBe(false)
    expect(RequestPasswordRecoveryInput.safeParse({ email: 'ok@example.test', userId: 'secret' }).success).toBe(false)
  })
  it.each([{}, { code: '123456', recoveryCode: 'recovery' }, { code: '12345' }, { recoveryCode: '' }])('rejects missing or ambiguous second factor %j', factor => {
    expect(ConfirmPasswordRecoveryInput.safeParse({ token, password: 'long enough password', ...factor }).success).toBe(false)
  })
  it.each([{ code: '123456' }, { recoveryCode: 'recovery' }])('requires the existing factor %j', factor => {
    expect(ConfirmPasswordRecoveryInput.parse({ token, password: 'long enough password', ...factor })).toMatchObject(factor)
  })
  it('accepts a body token only in its strict shape, without identity hints', () => {
    expect(InspectPasswordRecoveryInput.parse({ token })).toEqual({ token })
    for (const payload of [{ token: 'A'.repeat(42) }, { token: '../secret' }, { token, email: 'private@example.test' }]) {
      expect(InspectPasswordRecoveryInput.safeParse(payload).success).toBe(false)
    }
  })
})
