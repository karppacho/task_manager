import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../api/http'
import { person } from '../admin/ownershipTestSupport'
import { finishReset, recheckReset, resetAccessDenied, type ProfileReset } from './profileLink'

const viewer = person('administrator', { isAdmin: true })
const user = person('employee'), identity = {}
const pending: ProfileReset = { operation: { identity, viewerId: viewer.id, userId: user.id }, access: null, invite: null }
const invite = { user, link: { inviteUrl: '/invite/example', expiresAt: '2026-11-22T00:00:00Z' } }
const issued = finishReset(pending, pending.operation, invite)!
const card = { user, signInSet: false }

describe('full access reset from an employee profile', () => {
  it('only authorizes displaying the link after a profile and viewer check begun after the POST', () => {
    const access = {}
    expect(recheckReset(pending, pending, access, viewer, card)?.access).toBeNull()
    expect(issued.access).toBeNull()
    expect(recheckReset(issued, pending, access, viewer, card)?.access).toBeNull()
    expect(recheckReset(issued, pending, access, { ...viewer, isAdmin: false }, card)).toBeNull()
    expect(recheckReset(issued, issued, access, viewer, card)?.access).toBe(access)
  })

  it('keeps the exact link on ordinary refresh and drops it after the employee registers again', () => {
    const access = {}
    const checked = recheckReset(issued, issued, access, { ...viewer }, card)!
    expect(checked.access).toBe(access)
    expect(checked.invite).toBe(invite)
    expect(recheckReset(checked, checked, {}, viewer, { ...card, signInSet: true })).toBeNull()
    // An answer from a read that started before the POST finished cannot establish use of the new invitation.
    expect(recheckReset(issued, pending, {}, viewer, { ...card, signInSet: true })?.invite).toBe(invite)
  })

  it('discards a completed or pending result on loss of access, despite an invite grant', () => {
    for (const reset of [pending, issued]) {
      expect(recheckReset(reset, reset, {}, { ...viewer, isAdmin: false, rights: ['invite'] }, card)).toBeNull()
      expect(recheckReset(reset, reset, {}, { ...viewer, disabled: true }, card)).toBeNull()
      expect(recheckReset(reset, reset, {}, { ...viewer, id: 'other' }, card)).toBeNull()
      expect(recheckReset(reset, reset, {}, viewer, { ...card, user: person('other') })).toBeNull()
      expect(recheckReset(reset, reset, {}, viewer, { ...card, user: { ...user, disabled: true } })).toBeNull()
    }
  })

  it('ignores a delayed success or failure after dismissal, revocation or another operation', () => {
    const newer = { ...pending, operation: { ...pending.operation } }
    expect(finishReset(newer, pending.operation, invite)).toBe(newer)
    expect(finishReset(newer, pending.operation, null)).toBe(newer)
    expect(finishReset(null, pending.operation, invite)).toBeNull()
    expect(recheckReset(newer, pending, {}, { ...viewer, disabled: true }, card)).toBe(newer)
  })

  it('separates temporary read failures from confirmed access denial or a missing employee', () => {
    for (const error of [new TypeError('offline'), new DOMException('timeout', 'TimeoutError'), new ApiRequestError(503, { error: 'unavailable' })]) {
      expect(resetAccessDenied(error)).toBe(false)
    }
    for (const status of [401, 403, 404]) expect(resetAccessDenied(new ApiRequestError(status, { error: 'forbidden' }))).toBe(true)
  })
})
