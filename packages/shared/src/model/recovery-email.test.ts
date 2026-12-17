import { describe, expect, it } from 'vitest'
import { ConfirmRecoveryEmailInput, RecoveryEmailAddress, RemoveRecoveryEmailInput, RequestRecoveryEmailInput } from './recovery-email'

describe('private recovery email input contracts', () => {
  it('normalizes whitespace and case without changing the ordinary contact contract', () => {
    expect(RecoveryEmailAddress.parse(' User@Example.Test ')).toBe('user@example.test')
    expect(RecoveryEmailAddress.safeParse('x\r\nBcc: other@example.test').success).toBe(false)
  })
  it('requires exactly one existing second factor for sending/removing', () => {
    for (const factor of [{}, { code: '123456', recoveryCode: 'abcd' }]) {
      expect(RequestRecoveryEmailInput.safeParse({ email: 'a@example.test', ...factor }).success).toBe(false)
      expect(RemoveRecoveryEmailInput.safeParse(factor).success).toBe(false)
    }
    expect(RequestRecoveryEmailInput.safeParse({ email: 'a@example.test', code: '123456' }).success).toBe(true)
    expect(RemoveRecoveryEmailInput.safeParse({ recoveryCode: 'abcd' }).success).toBe(true)
  })
  it('binds confirmation to the secret alone, forbidding target/account overrides', () => {
    const token = 'a'.repeat(43)
    expect(ConfirmRecoveryEmailInput.safeParse({ token }).success).toBe(true)
    for (const fields of [{ email: 'a@example.test' }, { userId: 'other-user' }, { code: '123456' }]) {
      expect(ConfirmRecoveryEmailInput.safeParse({ token, ...fields }).success).toBe(false)
    }
  })
})
