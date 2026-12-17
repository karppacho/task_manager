import { moscowParts, type WorkSchedule } from '@task-manager/shared/model'
import { inArray, isNull } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { dailyReportDays, users } from '../../db/schema'
import { liveHub } from '../chats/hub'
import { lockStructure } from '../org/locks'

const HALF_HOUR_MS = 30 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** Unspecified schedule: weekdays at 17:30 Moscow, without implying a shift end. */
export function dailyReportReminderWindow(date: string, schedule: WorkSchedule | null): { at: Date; shiftEndsAt: Date | null } | null {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7
  if (!schedule) return weekday <= 5 ? { at: new Date(`${date}T17:30:00+03:00`), shiftEndsAt: null } : null
  if (!schedule.days.includes(weekday)) return null
  const shiftEndsAt = new Date(`${date}T${schedule.to}:00+03:00`)
  return { at: new Date(shiftEndsAt.getTime() - HALF_HOUR_MS), shiftEndsAt }
}

export async function sendDueDailyReportReminders(db: Db, now: Date): Promise<void> {
  const today = moscowParts(now).date
  const tomorrow = moscowParts(new Date(now.getTime() + DAY_MS)).date
  const inserted = await db.transaction(async tx => {
    await lockStructure(tx, 'read')
    const employees = await tx.select({ id: users.id, schedule: users.workSchedule }).from(users).where(isNull(users.disabledAt))
    const sent = await tx.select({ userId: dailyReportDays.userId, date: dailyReportDays.date }).from(dailyReportDays)
      .where(inArray(dailyReportDays.date, [today, tomorrow]))
    const sentKeys = new Set(sent.map(row => `${row.date}:${row.userId}`))
    const reminders = employees.flatMap(employee => [today, tomorrow].flatMap(date => {
      // Include a shift that ends in the first 30 minutes after midnight. Never backfill past report dates.
      const window = dailyReportReminderWindow(date, employee.schedule)
      if (!window || window.at > now || sentKeys.has(`${date}:${employee.id}`)) return []
      return [{ userId: employee.id, date, remindedAt: now, shiftEndsAt: window.shiftEndsAt }]
    }))
    if (!reminders.length) return []
    return tx.insert(dailyReportDays).values(reminders)
      .onConflictDoNothing({ target: [dailyReportDays.userId, dailyReportDays.date] })
      .returning({ userId: dailyReportDays.userId })
  })
  if (inserted.length) publishDailyReportsChanged([...new Set(inserted.map(row => row.userId))])
}

export function publishDailyReportsChanged(userIds: string[]): void {
  liveHub.publish(userIds, { type: 'daily.reports.changed' })
}
