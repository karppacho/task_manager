// For the tests of the tours: a TourContext without the app around it, and every layout and person a tour must be ready for.
import { ADMIN_RIGHT_KEYS, type HelpCaps, type UserDto } from '@task-manager/shared/model'
import type { TourContext } from './types'

const WORKER_CAPS: HelpCaps = { isAdmin: false, isOwner: false, hasReports: false, rights: [], tours: true }
const HEAD_CAPS: HelpCaps = { ...WORKER_CAPS, hasReports: true, rights: ['invite'] }
const OWNER_CAPS: HelpCaps = { isAdmin: true, isOwner: true, hasReports: true, rights: ADMIN_RIGHT_KEYS, tours: true }

const ME = {
  id: 'u-me',
  login: 'me',
  firstName: 'Анна',
  lastName: 'Тестова',
  role: 'member',
  isAdmin: false,
  disabled: false,
  rights: [],
} as unknown as UserDto

/** An ordinary employee on «Канбан» at a desktop, no card open; `overrides` change what a test is about. */
export function fakeTourContext(overrides: Partial<TourContext> = {}): TourContext {
  return {
    section: 'tasks',
    openTaskId: null,
    phone: false,
    tasksView: 'board',
    placesVisible: false,
    caps: WORKER_CAPS,
    showPulse: false,
    showAdmin: false,
    telegram: true,
    me: ME,
    ...overrides,
  }
}

/** Every combination a tour must be ready for: phone or desktop, «Отделы» or «Канбан», a card or none, who, from where. */
export function everyTourContext(): TourContext[] {
  const people = [
    { caps: WORKER_CAPS, showPulse: false, showAdmin: false, placesVisible: false },
    { caps: HEAD_CAPS, showPulse: true, showAdmin: false, placesVisible: true },
    { caps: OWNER_CAPS, showPulse: true, showAdmin: true, placesVisible: true },
  ]
  const out: TourContext[] = []
  for (const person of people)
    for (const phone of [false, true])
      for (const tasksView of ['places', 'board', 'list'] as const)
        for (const openTaskId of [null, 'T-1'])
          for (const section of ['tasks', 'help', 'people'] as const) {
            if (tasksView === 'places' && !person.placesVisible) continue
            out.push(fakeTourContext({ ...person, phone, tasksView, openTaskId, section }))
          }
  return out
}
