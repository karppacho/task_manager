import { z } from 'zod'
import { moscowParts } from './dates'
import { monthBounds, weekBounds } from './periods'

/** An actual Gregorian calendar day, transported as ISO, interpreted in Moscow. */
export const CalendarDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((day) => {
  const time = Date.parse(`${day}T00:00:00Z`)
  return day.slice(0, 4) !== '0000' && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day
}, 'Несуществующая дата')

export const PeriodSelection = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all') }),
  z.strictObject({ kind: z.literal('range'), from: CalendarDay, to: CalendarDay })
    .refine(({ from, to }) => from <= to, { message: 'Начало позже окончания', path: ['to'] }),
])
export type PeriodSelection = z.infer<typeof PeriodSelection>
export type PeriodPreset = 'last7' | 'last30' | 'week' | 'month' | 'year' | 'all'

const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

export function periodPreset(preset: PeriodPreset, now: Date): PeriodSelection {
  const today = moscowParts(now).date
  if (preset === 'all') return { kind: 'all' }
  if (preset === 'last7' || preset === 'last30') return { kind: 'range', from: shift(today, preset === 'last7' ? -6 : -29), to: today }
  if (preset === 'week') { const { from, end } = weekBounds(today); return { kind: 'range', from, to: end } }
  if (preset === 'month') return { kind: 'range', ...monthBounds(today) }
  return { kind: 'range', from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` }
}

/** Additive transport: legacy week/month+at and explicit range/all are mutually exclusive. */
export const AnalyticsQuery = z.strictObject({
  period: z.enum(['week', 'month', 'range', 'all']).default('week'),
  at: CalendarDay.optional(),
  from: CalendarDay.optional(),
  to: CalendarDay.optional(),
}).superRefine((value, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
  if (value.period === 'range') {
    if (!value.from) issue('from', 'Укажите начало диапазона')
    if (!value.to) issue('to', 'Укажите окончание диапазона')
    if (value.at !== undefined) issue('at', 'at недопустим для диапазона')
    if (value.from && value.to && value.from > value.to) issue('to', 'Начало позже окончания')
  } else {
    if (value.from !== undefined) issue('from', 'from допустим только для диапазона')
    if (value.to !== undefined) issue('to', 'to допустим только для диапазона')
    if (value.period === 'all' && value.at !== undefined) issue('at', 'at недопустим для всего времени')
  }
})
export type AnalyticsQuery = z.infer<typeof AnalyticsQuery>

export function analyticsQueryOf(selection: PeriodSelection): { period: 'all' } | { period: 'range'; from: string; to: string } {
  const value = PeriodSelection.parse(selection)
  return value.kind === 'all' ? { period: 'all' } : { period: 'range', from: value.from, to: value.to }
}

/** No year cutoff: the first relevant historical day through today; empty history is today. */
export function selectionBounds(selection: PeriodSelection, now: Date, historyDays: Iterable<string>): { from: string; to: string } {
  const value = PeriodSelection.parse(selection)
  if (value.kind === 'range') return { from: value.from, to: value.to }
  const today = moscowParts(now).date
  let first = today
  for (const day of historyDays) if (day < first && CalendarDay.safeParse(day).success) first = day
  return { from: first, to: today }
}
