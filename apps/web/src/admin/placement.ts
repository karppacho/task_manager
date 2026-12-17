import type { UserDto } from '@task-manager/shared/model'

// Where the office of a person comes from when their manager changes: the manager's office
// goes into an empty field and nowhere else. Nothing «переезжает» afterwards — a new manager, or the manager moving to another
// office, leaves the offices of those already placed as they are.

type WithOffice = Pick<UserDto, 'officeId'>

/**
 * The office to put on a person who gets a new manager: the manager's, but only when the person has none; null = leave it as it
 * is (the person has an office, or the manager has none). The employee card sends it along with the new manager.
 */
export function officeAfterManagerChange(person: WithOffice, newManager: WithOffice | null | undefined): string | null {
  if (person.officeId) return null
  return newManager?.officeId ?? null
}

/** The «Офис» field of the invitation form. */
export interface InviteOfficeField {
  officeId: string
  /** The inviter picked an office (or «Не указан») by hand. */
  touched: boolean
}

/**
 * The office field after the manager changed. While the field is the form's own (nobody picked an office by hand) it follows the
 * manager: their office, or empty when they have none. Once the inviter has chosen — an office, or «Не указан» — it stays.
 */
export function inviteOfficeAfterManager(field: InviteOfficeField, manager: WithOffice | null | undefined): string {
  return field.touched ? field.officeId : (manager?.officeId ?? '')
}
