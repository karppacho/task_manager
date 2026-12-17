import { describe, expect, it } from 'vitest'
import { ConfirmOwnershipInput, PreviewOwnershipInput } from './ownership'

const targetUserId = '00000000-0000-4000-8000-000000000001'
describe('ownership transfer input', () => {
  it('requires an explicit target and exactly one existing second factor', () => {
    expect(PreviewOwnershipInput.parse({ targetUserId })).toEqual({ targetUserId })
    expect(ConfirmOwnershipInput.parse({ targetUserId, previewToken: 'proof', code: ' 123456 ' }).code).toBe('123456')
    expect(ConfirmOwnershipInput.parse({ targetUserId, previewToken: 'proof', recoveryCode: ' backup ' }).recoveryCode).toBe('backup')
    for (const value of [{}, { code: '123456', recoveryCode: 'backup' }, { code: '12345' }, { recoveryCode: '' }]) {
      expect(ConfirmOwnershipInput.safeParse({ targetUserId, previewToken: 'proof', ...value }).success).toBe(false)
    }
  })
  it('does not accept client-selected roles, staffing changes or owner identity', () => {
    for (const extra of [{ role: 'owner' }, { managerId: targetUserId }, { ownerId: targetUserId }]) {
      expect(PreviewOwnershipInput.safeParse({ targetUserId, ...extra }).success).toBe(false)
      expect(ConfirmOwnershipInput.safeParse({ targetUserId, previewToken: 'proof', recoveryCode: 'backup', ...extra }).success).toBe(false)
    }
  })
})
