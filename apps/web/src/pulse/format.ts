import { pulseBounds, type PulsePeriod } from '@task-manager/shared/model'
import { shiftIsoDate } from '../dates'

/** Minutes as «20 мин», «3 ч 10 мин», «2 дн 5 ч»; «—» when there is nothing to average. */
export function formatMinutes(minutes: number | null): string {
  if (minutes === null) return '—'
  if (minutes < 60) return `${Math.max(minutes, 0)} мин`
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return hours < 10 && rest > 0 ? `${hours} ч ${rest} мин` : `${hours} ч`
  }
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  return hours > 0 ? `${days} дн ${hours} ч` : `${days} дн`
}

/** A short form for chart labels: «20м», «3ч», «2д». */
export function formatMinutesShort(minutes: number | null): string {
  if (minutes === null) return ''
  if (minutes < 60) return `${minutes}м`
  if (minutes < 1440) return `${Math.round(minutes / 60)}ч`
  return `${Math.round(minutes / 1440)}д`
}

/** «19.10» for a Moscow date. */
export const formatDayMonth = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`

/** The date to ask for after stepping a week or a month back (-1) or forward (+1) from `at`. */
export function stepAt(period: PulsePeriod, at: string, direction: -1 | 1): string {
  if (period === 'week') return shiftIsoDate(at, 7 * direction)
  const { from, to } = pulseBounds('month', at)
  return direction < 0 ? shiftIsoDate(from, -1) : shiftIsoDate(to, 1)
}

/** Whether the period containing `at` has not ended yet, so there is nothing to step forward to. */
export function isCurrentPeriod(period: PulsePeriod, at: string, today: string): boolean {
  return pulseBounds(period, at).end >= today
}
