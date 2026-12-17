import { describe, expect, it } from 'vitest'
import { firstWorkdayFrom, hasProductionCalendar, isWorkday, workdaysBefore } from './workdays'

function workdaysIn(year: number): number {
  let count = 0
  for (let date = new Date(Date.UTC(year, 0, 1)); date.getUTCFullYear() === year; date = new Date(date.getTime() + 86_400_000)) {
    if (isWorkday(date.toISOString().slice(0, 10))) count += 1
  }
  return count
}

describe('isWorkday', () => {
  it.each([2026, 2027])('matches the official total of 247 working days in %i', (year) => {
    expect(hasProductionCalendar(year)).toBe(true)
    expect(workdaysIn(year)).toBe(247)
  })

  it.each<[string, boolean]>([
    ['2026-01-09', false], // transfer from Sat Jan 3
    ['2026-01-12', true],
    ['2026-03-09', false], // Mar 8 falls on a Sunday
    ['2026-05-11', false], // May 9 falls on a Saturday
    ['2026-12-31', false], // transfer from Sun Jan 4
    ['2026-11-07', false], // an ordinary Saturday
    ['2027-02-20', true], // working Saturday
    ['2027-02-22', false],
    ['2027-11-05', false],
  ])('%s -> %s', (date, expected) => {
    expect(isWorkday(date)).toBe(expected)
  })

  describe('a year without a decree follows the Labour Code', () => {
    it('2028: holidays on weekdays are off, Nov 4 on a Saturday moves to Monday', () => {
      expect(hasProductionCalendar(2028)).toBe(false)
      // 260 weekdays minus Jan 3-7, Feb 23, Mar 8, May 1, May 9, Jun 12 and the Nov 6 transfer.
      expect(workdaysIn(2028)).toBe(249)
      for (const date of ['2028-01-03', '2028-01-07', '2028-02-23', '2028-03-08', '2028-05-01', '2028-05-09', '2028-06-12']) {
        expect(isWorkday(date), date).toBe(false)
      }
      expect(isWorkday('2028-11-06')).toBe(false)
      expect(isWorkday('2028-11-07')).toBe(true)
    })

    it('does not move the January holidays (only the decree does)', () => {
      // Jan 1 and Jan 8 2028 are Saturdays: Monday Jan 10 is an ordinary working day.
      expect(isWorkday('2028-01-10')).toBe(true)
    })

    it('a Sunday holiday moves to Monday, two weekend holidays to two Mondays', () => {
      expect(isWorkday('2030-02-25')).toBe(false) // Feb 23 2030 is a Saturday
      expect(isWorkday('2031-02-24')).toBe(false) // Feb 23 2031 is a Sunday
      expect(isWorkday('2031-03-10')).toBe(false) // Mar 8 2031 is a Saturday
      expect(isWorkday('2031-03-11')).toBe(true)
    })

    it('keeps ordinary weekends', () => {
      expect(isWorkday('2030-01-05')).toBe(false)
      expect(isWorkday('2030-01-09')).toBe(true)
    })
  })
})

describe('firstWorkdayFrom', () => {
  it('keeps a working day and skips days off', () => {
    expect(firstWorkdayFrom('2026-11-03')).toBe('2026-11-03')
    expect(firstWorkdayFrom('2026-11-04')).toBe('2026-11-05')
    expect(firstWorkdayFrom('2026-11-07')).toBe('2026-11-09')
    expect(firstWorkdayFrom('2028-11-04')).toBe('2028-11-07')
  })
})

describe('workdaysBefore', () => {
  it('skips weekends', () => {
    // Fri Nov 20 -> Fri Nov 13 is 5 working days earlier.
    expect(workdaysBefore('2026-11-20', 5)).toBe('2026-11-13')
  })

  it('skips holidays', () => {
    // Nov 4 2026 is a holiday: from Tue Nov 10 back 5 working days lands on Mon Nov 2.
    expect(workdaysBefore('2026-11-10', 5)).toBe('2026-11-02')
    // New year holidays: from Tue Jan 12 2027 back 5 lands on Fri Dec 25 2026.
    expect(workdaysBefore('2027-01-12', 5)).toBe('2026-12-25')
  })

  it('counts from a day off too', () => {
    expect(workdaysBefore('2026-11-08', 1)).toBe('2026-11-06')
  })
})
