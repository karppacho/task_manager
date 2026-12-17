import { describe, expect, it } from 'vitest'
import { dateInBounds, formatDate, isIsoDate, parseDate, periodBounds, presetPeriod } from './period'
describe('UI periods', () => {
  it('checks real dates strictly, including leap years and incomplete manual input', () => {
    expect(parseDate('29/02/24')).toBe('2024-02-29')
    expect(parseDate('31/12/99')).toBe('2099-12-31')
    expect(parseDate('31/12/99', '1999-12-01')).toBe('1999-12-31')
    expect(parseDate('29/02/25')).toBe(null)
    expect(parseDate('31/04/26')).toBe(null)
    expect(parseDate('1/11/26')).toBe(null)
    expect(parseDate('12/11/')).toBe(null)
    expect(parseDate('')).toBe('')
    expect(isIsoDate('2026-02-30')).toBe(false)
    expect(formatDate('2026-11-12')).toBe('12/11/26')
  })
  it('validates each bound and keeps open-ended intervals available', () => {
    expect(dateInBounds('2026-11-12', '2026-11-12', '2026-11-12')).toBe(true)
    expect(dateInBounds('2026-11-11', '2026-11-12')).toBe(false)
    expect(dateInBounds('2026-11-13', '', '2026-11-12')).toBe(false)
    expect(dateInBounds('', '2026-11-12')).toBe(true)
  })
  it('uses inclusive last 7/30 days and Monday through Sunday for the current week', () => {
    expect(presetPeriod('last7', '2026-11-12')).toEqual({ preset: 'last7', from: '2026-11-06', to: '2026-11-12' })
    expect(periodBounds(presetPeriod('last30', '2026-11-12'), '2026-11-12')).toEqual({ from: '2026-10-14', to: '2026-11-12' })
    expect(presetPeriod('week', '2026-11-15')).toMatchObject({ from: '2026-11-09', to: '2026-11-15' })
    expect(presetPeriod('month', '2024-02-18')).toMatchObject({ from: '2024-02-01', to: '2024-02-29' })
    expect(presetPeriod('year', '2026-11-12')).toMatchObject({ from: '2026-01-01', to: '2026-12-31' })
    expect(presetPeriod('all', '2026-11-12')).toMatchObject({ from: '', to: '' })
  })
  it('preserves explicitly supplied custom bounds and clears stale dates for all time', () => {
    expect(periodBounds({ preset: 'custom', from: '2020-01-01', to: '' }, '2026-11-12')).toEqual({ from: '2020-01-01', to: '' })
    expect(periodBounds({ preset: 'all', from: '2020-01-01', to: '2021-01-01' }, '2026-11-12')).toEqual({ from: '', to: '' })
  })
})
