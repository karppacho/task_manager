import type { UserDto } from '@task-manager/shared/model'
import type { OwnershipState } from './ownershipFlow'
import { errorCode } from '../api/errors'

/** A profile refresh can replace private card data without destroying the result of its own in-flight transfer. */
export function ownershipProfileVisible(
  opened: { identity: object; access: object; viewer: UserDto },
  current: { identity: object; access: object; viewer?: UserDto | null; error?: unknown },
  state: OwnershipState,
): boolean {
  const code = errorCode(current.error)
  if (opened.identity !== current.identity || code === 'unauthorized' || code === 'forbidden' || code === 'not_found' || current.viewer?.disabled
    || current.viewer && current.viewer.id !== opened.viewer.id) return false
  return opened.access === current.access || state.committed || state.phase === 'confirm' && state.busy
}
