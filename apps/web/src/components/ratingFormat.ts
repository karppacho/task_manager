import { isOtherYear } from '@task-manager/shared/model'
import { moscowToday } from '../dates'

const MONTHS_GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь']

const parts = (iso: string) => ({ year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)) - 1, day: Number(iso.slice(8, 10)) })

// A day stays on one line with its month when a narrow screen wraps the range.
const NBSP = ' '

/**
 * «26–30 октября», or «27 октября – 2 ноября» across a month border (YYYY-MM-DD in, inclusive). A date of another year than the
 * current one (`today`, the Moscow date the screen counts from) has its year: «26–30 октября 2027».
 */
export function formatRange(from: string, to: string, today: string = moscowToday()): string {
  const a = parts(from)
  const b = parts(to)
  const year = (iso: string) => (isOtherYear(iso, today) ? `${NBSP}${iso.slice(0, 4)}` : '')
  if (a.month === b.month && a.year === b.year) {
    return a.day === b.day
      ? `${a.day}${NBSP}${MONTHS_GENITIVE[a.month]}${year(from)}`
      : `${a.day}–${b.day}${NBSP}${MONTHS_GENITIVE[b.month]}${year(from)}`
  }
  return `${a.day}${NBSP}${MONTHS_GENITIVE[a.month]}${year(from)} – ${b.day}${NBSP}${MONTHS_GENITIVE[b.month]}${year(to)}`
}

/** «Октябрь 2026». */
export function formatMonth(from: string): string {
  const { year, month } = parts(from)
  const name = MONTHS[month]!
  return `${name[0]!.toUpperCase()}${name.slice(1)} ${year}`
}

/** Points keep their sign: «+12», «−2», «0». */
export function formatPoints(points: number): string {
  return points > 0 ? `+${points}` : points < 0 ? `−${-points}` : '0'
}
