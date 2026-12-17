import { moscowParts } from '@task-manager/shared/model'

/** «2026-10-27 12:30» in Moscow time from an ISO instant. */
export function shortMoment(iso: string): string {
  const { date, time } = moscowParts(new Date(iso))
  return `${date} ${time.slice(0, 5)}`
}
