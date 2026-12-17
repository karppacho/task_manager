export const PERIOD_PRESETS = ['last7', 'last30', 'week', 'month', 'year', 'custom', 'all'] as const
export type PeriodPreset = typeof PERIOD_PRESETS[number]
export interface PeriodValue { preset: PeriodPreset; from: string; to: string }
export const defaultPeriodValue: PeriodValue = { preset: 'all', from: '', to: '' }
export const PERIOD_LABELS: Record<PeriodPreset, string> = {
  last7: 'Последние 7 дней', last30: 'Последние 30 дней', week: 'Текущая неделя', month: 'Текущий месяц', year: 'Текущий год', custom: 'Произвольный', all: 'Всё время',
}
export function parsePeriodPreset(raw: string): PeriodPreset | null {
  return PERIOD_PRESETS.find(preset => preset === raw) ?? null
}
export function isIsoDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false
  const date = new Date(`${raw}T12:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === raw && raw >= '1900-01-01' && raw <= '2099-12-31'
}
export function formatDate(value: string): string {
  return isIsoDate(value) ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(2, 4)}` : ''
}
export function parseDate(value: string, referenceDate = ''): string | null {
  if (!value.trim()) return ''
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(value)
  if (!match) return null
  // Preserve the selected date's century; a new manual date uses the current century.
  const century = isIsoDate(referenceDate) ? referenceDate.slice(0, 2) : '20'
  const year = `${century}${match[3]}`
  const iso = `${year}-${match[2]}-${match[1]}`
  return isIsoDate(iso) ? iso : null
}
export function dateInBounds(value: string, min = '', max = ''): boolean {
  return value === '' || (isIsoDate(value) && (!min || value >= min) && (!max || value <= max))
}
function shift(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
/** UI calendar bounds only; API normalization remains owned by shared/server. */
export function periodBounds(value: PeriodValue, today: string): { from: string; to: string } {
  if (value.preset === 'all') return { from: '', to: '' }
  if (value.preset === 'custom') return { from: value.from, to: value.to }
  if (!isIsoDate(today)) return { from: '', to: '' }
  if (value.preset === 'last7' || value.preset === 'last30') return { from: shift(today, value.preset === 'last7' ? -6 : -29), to: today }
  if (value.preset === 'week') {
    const monday = shift(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7))
    return { from: monday, to: shift(monday, 6) }
  }
  if (value.preset === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` }
  const from = `${today.slice(0, 7)}-01`
  const next = new Date(`${from}T12:00:00Z`)
  next.setUTCMonth(next.getUTCMonth() + 1)
  next.setUTCDate(0)
  return { from, to: next.toISOString().slice(0, 10) }
}
export function presetPeriod(preset: PeriodPreset, today: string): PeriodValue {
  const value = { preset, from: '', to: '' }
  return { ...value, ...periodBounds(value, today) }
}
