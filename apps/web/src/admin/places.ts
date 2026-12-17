import type { FillOfficesResultDto, PlaceDto } from '@task-manager/shared/model'
import { apiErrorBody, errorCode } from '../api/errors'
import { plural } from '../dates'

// The words of «Отделы и офисы» in the admin section: what deleting a place leaves behind, the result of «Заполнить пустые офисы»,
// the numbers. Plain functions, so that the wording is checked by tests.

export type PlaceKind = 'unit' | 'office'

export const peopleText = (count: number) => `${count} ${plural(count, ['человек', 'человека', 'человек'])}`

export const membersText = (count: number) => `${count} ${plural(count, ['участник', 'участника', 'участников'])}`

/** The question over the place to be deleted. */
export const deleteQuestion = (name: string) => `Удалить «${name}»?`

/**
 * What deleting does to the people in it: «5 человек останутся без отдела» (without an office for an office). Empty for a place
 * with nobody, which is only asked about.
 */
export function leftWithout(kind: PlaceKind, people: number): string {
  if (people <= 0) return ''
  return `${peopleText(people)} ${plural(people, ['останется', 'останутся', 'останутся'])} без ${kind === 'unit' ? 'отдела' : 'офиса'}`
}

/** The result of «Заполнить пустые офисы по руководителям»; the journal says the same. */
export function fillResultText(result: Pick<FillOfficesResultDto, 'filled' | 'skippedNoManagerOffice' | 'alreadySet'>): string {
  return `Заполнено ${result.filled}; пропущено, у руководителя нет офиса, — ${result.skippedNoManagerOffice}; уже было — ${result.alreadySet}`
}

/**
 * The number of people the server found when the deletion was asked with another one (409 confirm_required, details.people);
 * null for any other answer. The window asks again with it.
 */
export function confirmPeopleFrom(error: unknown): number | null {
  if (errorCode(error) !== 'confirm_required') return null
  const details = apiErrorBody(error)?.details
  const people = typeof details === 'object' && details !== null ? (details as { people?: unknown }).people : undefined
  return typeof people === 'number' && Number.isInteger(people) && people >= 0 ? people : null
}

/** The list as the screen shows it: by the server's order (`sort`, then name), the names compared the way people read them. */
export function sortedPlaces(places: readonly PlaceDto[]): PlaceDto[] {
  return [...places].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, 'ru'))
}
