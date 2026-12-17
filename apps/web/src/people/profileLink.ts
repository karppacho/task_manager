import { checkAccountAction, type EmployeeCardDto, type UserDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import type { IssuedInvite } from './InviteLinkCard'

export interface ProfileReset {
  operation: { identity: object; viewerId: string; userId: string }
  access: object | null
  invite: IssuedInvite | null
  refreshFinished?: boolean
}

export function finishReset(current: ProfileReset | null, operation: ProfileReset['operation'], invite: IssuedInvite | null): ProfileReset | null {
  if (current?.operation !== operation) return current
  return invite ? { ...current, invite, access: null } : null
}

export function recheckReset(current: ProfileReset | null, checked: ProfileReset | null, access: object, viewer: UserDto, card: Pick<EmployeeCardDto, 'user' | 'signInSet'>): ProfileReset | null {
  if (!current || current.operation !== checked?.operation) return current
  if (viewer.disabled || card.user.disabled || viewer.id !== current.operation.viewerId || card.user.id !== current.operation.userId) return null
  if (checkAccountAction(viewer, { ...card.user, inUse: true }, 'reissue') !== null) return null
  // A read begun before the POST completed may revoke access, but cannot authorize displaying the result.
  if (!checked.invite) return current
  if (card.signInSet) return null
  return { ...current, access }
}

export function resetAccessDenied(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status)
}
