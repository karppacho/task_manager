/**
 * Russian production calendar: which dates are working days. Each year lists weekdays that are
 * days off (holidays and transfers) and weekend days that are working. Add the next year when the
 * government decree on transfers comes out (usually in September); until then the year follows the
 * Labour Code holidays (laborCodeCalendar).
 */
interface YearCalendar {
  /** Mon-Fri dates that are days off. */
  daysOff: readonly string[]
  /** Sat/Sun dates that are working days. */
  workingWeekends: readonly string[]
}

const CALENDAR: Record<number, YearCalendar> = {
  // Постановление Правительства РФ от 24.09.2025 № 1466: 247 working days, no working Saturdays.
  2026: {
    daysOff: [
      '2026-01-01', '2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09',
      '2026-02-23', '2026-03-09', '2026-05-01', '2026-05-11', '2026-06-12', '2026-11-04', '2026-12-31',
    ],
    workingWeekends: [],
  },
  // Постановление Правительства РФ от 17.09.2026 № 1187 (Jan 2 -> Nov 5, Jan 3 -> Dec 31, Feb 20 -> Feb 22): 247 working days.
  2027: {
    daysOff: [
      '2027-01-01', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08',
      '2027-02-22', '2027-02-23', '2027-03-08', '2027-05-03', '2027-05-10', '2027-06-14',
      '2027-11-04', '2027-11-05', '2027-12-31',
    ],
    workingWeekends: ['2027-02-20'],
  },
}

/** Non-working holidays of the Labour Code, art. 112 (MM-DD). */
const LABOR_CODE_HOLIDAYS = [
  '01-01', '01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08',
  '02-23', '03-08', '05-01', '05-09', '06-12', '11-04',
]

const DAY_MS = 86_400_000
const parse = (iso: string) => new Date(`${iso}T00:00:00Z`)
const format = (date: Date) => date.toISOString().slice(0, 10)
const isWeekend = (iso: string) => {
  const weekday = parse(iso).getUTCDay()
  return weekday === 0 || weekday === 6
}

/**
 * A year without a decree: the Labour Code holidays, and a holiday on a weekend gives the next working day off.
 * The January ones are not moved: only the decree moves them.
 */
function laborCodeCalendar(year: number): YearCalendar {
  const holidays = LABOR_CODE_HOLIDAYS.map((day) => `${year}-${day}`)
  const off = new Set(holidays)
  for (const holiday of holidays) {
    if (holiday.slice(5, 7) === '01' || !isWeekend(holiday)) continue
    let date = parse(holiday)
    do date = new Date(date.getTime() + DAY_MS)
    while (isWeekend(format(date)) || off.has(format(date)))
    off.add(format(date))
  }
  return { daysOff: [...off].filter((iso) => !isWeekend(iso)).sort(), workingWeekends: [] }
}

const derived = new Map<number, YearCalendar>()

function calendarOf(year: number): YearCalendar {
  const known = CALENDAR[year]
  if (known) return known
  let calendar = derived.get(year)
  if (!calendar) {
    calendar = laborCodeCalendar(year)
    derived.set(year, calendar)
  }
  return calendar
}

/** Years with a government decree; the others follow the Labour Code holidays, without the decree's transfers. */
export function hasProductionCalendar(year: number): boolean {
  return year in CALENDAR
}

/** YYYY-MM-DD in Moscow terms (calendar dates carry no timezone). */
export function isWorkday(iso: string): boolean {
  const year = calendarOf(Number(iso.slice(0, 4)))
  if (year.daysOff.includes(iso)) return false
  if (year.workingWeekends.includes(iso)) return true
  return !isWeekend(iso)
}

/** The date itself when it is a working day, otherwise the next working day (a deadline on a holiday). */
export function firstWorkdayFrom(iso: string): string {
  let date = parse(iso)
  while (!isWorkday(format(date))) date = new Date(date.getTime() + DAY_MS)
  return format(date)
}

/** The working day `n` working days before `iso`, e.g. a week ahead of a deadline is 5 working days before it. */
export function workdaysBefore(iso: string, n: number): string {
  let date = parse(iso)
  for (let left = n; left > 0; ) {
    date = new Date(date.getTime() - DAY_MS)
    if (isWorkday(format(date))) left -= 1
  }
  return format(date)
}
