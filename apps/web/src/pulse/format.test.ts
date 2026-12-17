import { describe, expect, it } from 'vitest'
import { formatMinutes, formatMinutesShort, isCurrentPeriod, stepAt } from './format'

describe('formatMinutes', () => {
  it('reads minutes, hours and days', () => {
    expect([null, 0, 20, 60, 190, 720, 1440, 1740, 3000].map(formatMinutes)).toEqual([
      '—',
      '0 мин',
      '20 мин',
      '1 ч',
      '3 ч 10 мин',
      '12 ч',
      '1 дн',
      '1 дн 5 ч',
      '2 дн 2 ч',
    ])
  })
  it('has a short form for the chart', () => {
    expect([null, 20, 190, 2900].map(formatMinutesShort)).toEqual(['', '20м', '3ч', '2д'])
  })
})

describe('stepAt', () => {
  it('moves by a week or a month', () => {
    expect(stepAt('week', '2026-10-20', -1)).toBe('2026-10-13')
    expect(stepAt('week', '2026-10-20', 1)).toBe('2026-10-27')
    expect(stepAt('month', '2026-10-20', -1)).toBe('2026-09-30')
    expect(stepAt('month', '2026-10-20', 1)).toBe('2026-11-01')
  })
  it('stops at the current period', () => {
    expect(isCurrentPeriod('week', '2026-10-27', '2026-10-29')).toBe(true)
    expect(isCurrentPeriod('week', '2026-10-20', '2026-10-29')).toBe(false)
    expect(isCurrentPeriod('month', '2026-10-01', '2026-10-29')).toBe(true)
    expect(isCurrentPeriod('month', '2026-09-30', '2026-10-29')).toBe(false)
  })
})
