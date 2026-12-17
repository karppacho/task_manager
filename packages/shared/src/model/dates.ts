import { REMINDER_TIME } from './notifications'
import type { Task } from './types'

/** Europe/Moscow is UTC+3 all year (no DST since 2014). */
const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000
const DAY_MS = 86_400_000
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
/** Moscow wall-clock date and HH:MM as an instant (UTC+3 all year). */
const moscowInstant = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+03:00`)

/** Moscow wall clock for an instant, independent of the machine timezone. */
export function moscowParts(now: Date): { date: string; time: string } {
  const iso = new Date(now.getTime() + MOSCOW_OFFSET_MS).toISOString()
  return { date: iso.slice(0, 10), time: iso.slice(11, 23) }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** The Moscow year of a calendar date (YYYY-MM-DD, as written) or of an instant (its Moscow date); null for what is no date. */
function moscowYear(at: string | Date): string | null {
  if (typeof at === 'string' && ISO_DATE.test(at)) return at.slice(0, 4)
  const instant = typeof at === 'string' ? new Date(at) : at
  return Number.isNaN(instant.getTime()) ? null : moscowParts(instant).date.slice(0, 4)
}

/**
 * The one rule for printing a date, on the web and in the server's texts: a date outside the current year (Moscow) carries its year
 * («20 окт» → «20 окт 2027»), so a deadline a year away is not read as this year's. `at` is a calendar date (YYYY-MM-DD) or an
 * instant; `now` is an instant or today's Moscow date. What is no date never asks for a year.
 */
export function isOtherYear(at: string | Date, now: string | Date = new Date()): boolean {
  const year = moscowYear(at)
  const current = moscowYear(now)
  return year !== null && current !== null && year !== current
}

/**
 * The board's rule (the board, filters, MCP): without dueTime the whole due day is available; with it, the task
 * is overdue from the first moment past that minute. A date-only task is overdue here from 00:00 the next day,
 * while overdueAt (notifications, rating) waits until 09:00: the two differ between 00:00 and 09:00.
 */
export function isOverdue(task: Pick<Task, 'status' | 'dueDate' | 'dueTime'>, now: Date): boolean {
  if (task.status === 'done' || task.status === 'review') return false
  const { date, time } = moscowParts(now)
  if (date !== task.dueDate) return date > task.dueDate
  return task.dueTime !== null && time > `${task.dueTime}:00.000`
}

/**
 * The notifications' and the rating's rule: when a task becomes overdue — past its time, or at 09:00
 * (REMINDER_TIME) the next day when it has none, together with the «Срок прошёл» notice. See isOverdue for the board.
 */
export function overdueAt(task: Pick<Task, 'dueDate' | 'dueTime'>): Date {
  return task.dueTime ? moscowInstant(task.dueDate, task.dueTime) : moscowInstant(addDays(task.dueDate, 1), REMINDER_TIME)
}

export interface ReminderOffset {
  days: number
  /** Count working days by the Russian production calendar (./workdays) instead of calendar days. */
  workingDaysOnly: boolean
}

/**
 * Due reminders for the responsible at 09:00 Moscow: a week ahead (5 working days) and on the last
 * working day before the deadline (a Monday task is reminded on Friday), plus the overdue notice.
 * The server's notification scheduler runs them.
 */
export const reminderOffsets: { beforeDays: readonly ReminderOffset[]; atOverdue: boolean } = {
  beforeDays: [
    { days: 5, workingDaysOnly: true },
    { days: 1, workingDaysOnly: true },
  ],
  atOverdue: true,
}
