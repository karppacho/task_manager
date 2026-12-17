import { WORK_FORMAT_LABELS, type WorkSchedule } from '@task-manager/shared/model'

/** Day numbers as in the contract: 1 = Monday … 7 = Sunday. */
export const DAY_LABELS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'] as const

/** «пн–пт», «пн, ср, пт», «пн–ср, сб»: runs of three or more days collapse into a range. */
export function formatDays(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1
    const first = DAY_LABELS[sorted[i] - 1]
    const last = DAY_LABELS[sorted[j] - 1]
    if (j - i >= 2) parts.push(`${first}–${last}`)
    else for (let k = i; k <= j; k += 1) parts.push(DAY_LABELS[sorted[k] - 1])
    i = j + 1
  }
  return parts.join(', ')
}

/** «пн–пт 09:00–18:00 · офис». */
export function formatSchedule(schedule: WorkSchedule): string {
  return `${formatDays(schedule.days)} ${schedule.from}–${schedule.to} · ${WORK_FORMAT_LABELS[schedule.format]}`
}
