import { isOtherYear, moscowParts, type Task } from '@task-manager/shared/model'

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const DAY_MS = 86_400_000

// Calendar dates are YYYY-MM-DD strings; arithmetic runs in UTC so the machine timezone never leaks in.
const parseIsoDate = (iso: string) => new Date(`${iso}T00:00:00Z`)

/** Today's date in Moscow, where all deadlines live. */
export function moscowToday(now: Date = new Date()): string {
  return moscowParts(now).date
}

export function shiftIsoDate(iso: string, days: number): string {
  const date = parseIsoDate(iso)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((parseIsoDate(toIso).getTime() - parseIsoDate(fromIso).getTime()) / DAY_MS)
}

/** Russian plural form: plural(2, ['день', 'дня', 'дней']) → 'дня'. */
export function plural(n: number, [one, few, many]: [string, string, string]): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

/** The Moscow date (YYYY-MM-DD) of a timestamp: the day «created» or «closed» falls on for the people here, not the UTC one. */
export function moscowDay(timestamp: string): string {
  const at = new Date(timestamp)
  return Number.isNaN(at.getTime()) ? timestamp : moscowParts(at).date
}

/** `Intl` option for a date written with its month name: the year, but only outside the current one (the rule of isOtherYear). */
export function yearIfOther(at: Date, now: Date = new Date()): { year?: 'numeric' } {
  return isOtherYear(at, now) ? { year: 'numeric' } : {}
}

/** "20 окт", and "20 окт 2027" outside the current year (isOtherYear). `today` is the Moscow date the screen counts from. */
export function formatDay(iso: string, today: string = moscowToday()): string {
  const day = iso.slice(0, 10)
  const date = parseIsoDate(day)
  const year = isOtherYear(day, today) ? ` ${date.getUTCFullYear()}` : ''
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}${year}`
}

/**
 * "Сегодня, 18:00", "Завтра", "30 окт", "18 окт · −2 дня". Cards show the time only for today and
 * tomorrow; `withTime` (the task panel) shows it for any day: "30 окт, 15:30". Another year has its year: "30 окт 2027, 15:30".
 */
export function formatDue(task: Pick<Task, 'dueDate' | 'dueTime'>, today: string, overdue: boolean, withTime = false): string {
  const diff = daysBetween(today, task.dueDate)
  const time = task.dueTime ? `, ${task.dueTime}` : ''
  if (diff === 0) return `Сегодня${time}`
  if (diff === 1) return `Завтра${time}`
  const label = `${formatDay(task.dueDate, today)}${withTime ? time : ''}`
  return overdue ? `${label} · −${-diff} ${plural(-diff, ['день', 'дня', 'дней'])}` : label
}
