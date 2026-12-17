import { describe, expect, it } from 'vitest'
import { inviteOfficeAfterManager, officeAfterManagerChange } from './placement'

describe('officeAfterManagerChange', () => {
  it('puts the new manager’s office into an empty field', () => {
    expect(officeAfterManagerChange({ officeId: null }, { officeId: 'officeA' })).toBe('officeA')
  })

  it('leaves an office the person already has', () => {
    expect(officeAfterManagerChange({ officeId: 'mira' }, { officeId: 'officeA' })).toBeNull()
    expect(officeAfterManagerChange({ officeId: 'officeA' }, { officeId: 'officeA' })).toBeNull()
  })

  it('does nothing when the new manager has no office', () => {
    expect(officeAfterManagerChange({ officeId: null }, { officeId: null })).toBeNull()
    expect(officeAfterManagerChange({ officeId: 'mira' }, { officeId: null })).toBeNull()
  })

  it('does nothing when the manager is unknown (not in the directory)', () => {
    expect(officeAfterManagerChange({ officeId: null }, undefined)).toBeNull()
    expect(officeAfterManagerChange({ officeId: null }, null)).toBeNull()
  })

  it('treats a missing field of an old offline copy of the directory as an empty one', () => {
    expect(officeAfterManagerChange({} as { officeId: null }, { officeId: 'officeA' })).toBe('officeA')
    expect(officeAfterManagerChange({ officeId: null }, {} as { officeId: null })).toBeNull()
  })
})

describe('inviteOfficeAfterManager', () => {
  it('follows the manager while nobody picked an office by hand', () => {
    expect(inviteOfficeAfterManager({ officeId: '', touched: false }, { officeId: 'officeA' })).toBe('officeA')
    // Chosen manager changed: the office the form filled in earlier is replaced, not kept.
    expect(inviteOfficeAfterManager({ officeId: 'officeA', touched: false }, { officeId: 'mira' })).toBe('mira')
    expect(inviteOfficeAfterManager({ officeId: 'officeA', touched: false }, { officeId: null })).toBe('')
    expect(inviteOfficeAfterManager({ officeId: '', touched: false }, undefined)).toBe('')
  })

  it('keeps what the inviter picked, whoever the manager is', () => {
    expect(inviteOfficeAfterManager({ officeId: 'sklad', touched: true }, { officeId: 'officeA' })).toBe('sklad')
    // «Не указан» chosen on purpose is a choice too.
    expect(inviteOfficeAfterManager({ officeId: '', touched: true }, { officeId: 'officeA' })).toBe('')
  })
})
