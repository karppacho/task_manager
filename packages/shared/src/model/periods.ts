import { isWorkday } from './workdays'

// Weeks, months and working-day spans in Moscow dates (YYYY-MM-DD): the rating and the pulse
// count over the same periods.

const DAY_MS = 86_400_000
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

/** Working days in (from, to]. */
export function workdaysBetween(from: string, to: string): number {
  let count = 0
  for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) if (isWorkday(day)) count += 1
  return count
}

/** Monday and Friday of the week containing `date`, plus the Sunday that closes it (weekend events belong to that week). */
export function weekBounds(date: string): { from: string; to: string; end: string } {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() // 0 = Sunday
  const monday = addDays(date, -((weekday + 6) % 7))
  return { from: monday, to: addDays(monday, 4), end: addDays(monday, 6) }
}

export function monthBounds(date: string): { from: string; to: string } {
  const from = `${date.slice(0, 8)}01`
  const next = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 1))
  return { from, to: addDays(next.toISOString().slice(0, 10), -1) }
}

/** The last working day of the Mon–Fri week containing `date`, or null when the week has none. */
export function lastWorkdayOfWeek(date: string): string | null {
  const { from } = weekBounds(date)
  for (let i = 4; i >= 0; i -= 1) if (isWorkday(addDays(from, i))) return addDays(from, i)
  return null
}
