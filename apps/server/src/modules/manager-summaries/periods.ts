import { monthBounds, moscowParts, weekBounds, type ManagerSummaryPayload } from '@task-manager/shared/model'

export interface ManagerSummaryWindow {
  period: ManagerSummaryPayload['period']
  from: string
  to: string
  scheduledAt: Date
  /** Weekly windows exclude their previous Friday cutoff, monthly windows include the first midnight. */
  start: Date
  end: Date
  /** A deferred month ends just before the first midnight of the following month. */
  endExclusive: boolean
}

const dayMs = 86_400_000
const shiftDay = (date: string, delta: number) => new Date(Date.parse(date + 'T00:00:00Z') + delta * dayMs).toISOString().slice(0, 10)
const evening = (date: string) => new Date(date + 'T18:00:00+03:00')
const midnight = (date: string) => new Date(date + 'T00:00:00+03:00')

/** Clock advances once per Moscow evening, including after a restart between scheduled reports. */
export function latestSummaryEvening(now: Date): Date {
  const { date } = moscowParts(now)
  const today = evening(date)
  return today <= now ? today : evening(shiftDay(date, -1))
}

/** Earliest outstanding delivery day. If both reports are due they are returned in inbox order. */
export function nextManagerSummaryWindows(after: Date, through: Date): ManagerSummaryWindow[] {
  const lastDate = moscowParts(through).date
  for (let day = moscowParts(after).date; day <= lastDate; day = shiftDay(day, 1)) {
    const scheduledAt = evening(day)
    if (scheduledAt <= after || scheduledAt > through) continue
    const weekday = scheduledAt.getUTCDay()
    if (weekday === 0 || weekday === 6) continue

    const windows: ManagerSummaryWindow[] = []
    if (weekday === 5) {
      const { from, to } = weekBounds(day)
      windows.push({ period: 'week', from, to, scheduledAt, start: evening(shiftDay(day, -7)), end: scheduledAt, endExclusive: false })
    }
    // A Monday on the 1st or 2nd follows a month that ended on Sunday or Saturday respectively.
    const deferred = weekday === 1 && Number(day.slice(8)) <= 2
    const month = monthBounds(deferred ? shiftDay(day.slice(0, 8) + '01', -1) : day)
    if (day === month.to || deferred) {
      const end = deferred ? midnight(shiftDay(month.to, 1)) : scheduledAt
      windows.push({ period: 'month', ...month, scheduledAt, start: midnight(month.from), end, endExclusive: deferred })
    }
    if (windows.length) return windows
  }
  return []
}
