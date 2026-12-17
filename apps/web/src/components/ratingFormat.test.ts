import { describe, expect, it, vi } from 'vitest'
import { formatMonth, formatPoints, formatRange } from './ratingFormat'

// A day stays with its month (and the year with them) on one line: a no-break space between.
const nb = ' '

describe('formatRange', () => {
  const today = '2026-11-03'

  it('writes the ranges of this year as it always did', () => {
    expect(formatRange('2026-10-26', '2026-10-30', today)).toBe(`26–30${nb}октября`)
    expect(formatRange('2026-10-27', '2026-11-02', today)).toBe(`27${nb}октября – 2${nb}ноября`)
    expect(formatRange('2026-10-27', '2026-10-27', today)).toBe(`27${nb}октября`)
  })

  it('adds the year to a range of another year', () => {
    expect(formatRange('2027-10-25', '2027-10-31', today)).toBe(`25–31${nb}октября${nb}2027`)
    expect(formatRange('2027-10-27', '2027-11-02', today)).toBe(`27${nb}октября${nb}2027 – 2${nb}ноября${nb}2027`)
    expect(formatRange('2027-03-01', '2027-03-01', today)).toBe(`1${nb}марта${nb}2027`)
    expect(formatRange('2025-06-02', '2025-06-08', today)).toBe(`2–8${nb}июня${nb}2025`)
  })

  it('writes the year on whichever end of a range over the turn of the year is not of the current one', () => {
    expect(formatRange('2026-12-28', '2027-01-03', '2027-01-02')).toBe(`28${nb}декабря${nb}2026 – 3${nb}января`)
    expect(formatRange('2026-12-28', '2027-01-03', '2026-12-30')).toBe(`28${nb}декабря – 3${nb}января${nb}2027`)
  })

  it('reads «the current year» from the real clock, in Moscow time, when no day is given', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-31T21:30:00Z')) // already 2027 in Moscow
      expect(formatRange('2027-03-02', '2027-03-08')).toBe(`2–8${nb}марта`)
      expect(formatRange('2026-12-28', '2027-01-03')).toBe(`28${nb}декабря${nb}2026 – 3${nb}января`)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('formatMonth', () => {
  it('always has the year, as before', () => {
    expect(formatMonth('2026-10-01')).toBe('Октябрь 2026')
    expect(formatMonth('2027-01-01')).toBe('Январь 2027')
  })
})

describe('formatPoints', () => {
  it('keeps the sign', () => {
    expect(formatPoints(12)).toBe('+12')
    expect(formatPoints(-2)).toBe('−2')
    expect(formatPoints(0)).toBe('0')
  })
})
