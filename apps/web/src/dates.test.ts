import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDay, formatDue, moscowDay, moscowToday, yearIfOther } from './dates'

// A date outside the current year (Moscow) carries its year; the texts of this year stay as they were (isOtherYear, shared/model/dates.ts).

const at = (iso: string) => new Date(iso)

afterEach(() => vi.useRealTimers())

describe('formatDay', () => {
  const today = '2026-11-03'

  it('writes «20 окт» for a day of the current year, as it always did', () => {
    expect(formatDay('2026-10-20', today)).toBe('20 окт')
    expect(formatDay('2026-01-01', today)).toBe('1 янв')
    expect(formatDay('2026-12-31', today)).toBe('31 дек')
  })

  it('adds the year to a day of another year', () => {
    expect(formatDay('2027-01-12', today)).toBe('12 янв 2027')
    expect(formatDay('2025-12-31', today)).toBe('31 дек 2025')
  })

  it('counts the current year from the day the screen is on: the turn of the year', () => {
    expect(formatDay('2027-01-01', '2026-12-31')).toBe('1 янв 2027')
    expect(formatDay('2027-01-01', '2027-01-01')).toBe('1 янв')
    expect(formatDay('2026-12-31', '2027-01-01')).toBe('31 дек 2026')
  })

  it('cuts a timestamp to its date', () => {
    expect(formatDay('2026-10-30T09:00:00.000Z', today)).toBe('30 окт')
    expect(formatDay('2027-10-30T09:00:00.000Z', today)).toBe('30 окт 2027')
  })

  it('takes today from the real clock when none is given, in Moscow time', () => {
    vi.useFakeTimers()
    vi.setSystemTime(at('2026-12-31T20:59:00Z')) // 23:59 on 31 December in Moscow
    expect(formatDay('2027-01-02')).toBe('2 янв 2027')
    vi.setSystemTime(at('2026-12-31T21:01:00Z')) // 00:01 on 1 January 2027
    expect(formatDay('2027-01-02')).toBe('2 янв')
    expect(formatDay('2026-12-31')).toBe('31 дек 2026')
  })
})

describe('formatDue', () => {
  const today = '2026-11-03'
  const due = (dueDate: string, dueTime: string | null = null) => ({ dueDate, dueTime })

  it('keeps every text of this year: the words, the time, the days overdue', () => {
    expect(formatDue(due('2026-11-03', '18:00'), today, false)).toBe('Сегодня, 18:00')
    expect(formatDue(due('2026-11-04'), today, false)).toBe('Завтра')
    expect(formatDue(due('2026-11-30'), today, false)).toBe('30 ноя')
    expect(formatDue(due('2026-11-30', '15:30'), today, false)).toBe('30 ноя')
    expect(formatDue(due('2026-11-30', '15:30'), today, false, true)).toBe('30 ноя, 15:30')
    expect(formatDue(due('2026-10-18'), today, true)).toBe('18 окт · −16 дней')
  })

  it('adds the year to a deadline of another year, before the time', () => {
    expect(formatDue(due('2027-01-12'), today, false)).toBe('12 янв 2027')
    expect(formatDue(due('2027-01-12', '15:30'), today, false, true)).toBe('12 янв 2027, 15:30')
    expect(formatDue(due('2025-12-30'), today, true)).toBe('30 дек 2025 · −308 дней')
  })

  it('says «Сегодня» and «Завтра» across the turn of the year, without a year', () => {
    expect(formatDue(due('2027-01-01'), '2026-12-31', false)).toBe('Завтра')
    expect(formatDue(due('2027-01-01', '09:00'), '2027-01-01', false)).toBe('Сегодня, 09:00')
  })

  it('counts the year from the today it is given, which follows the clock', () => {
    expect(formatDue(due('2027-01-12'), '2026-12-31', false)).toBe('12 янв 2027')
    expect(formatDue(due('2027-01-12'), '2027-01-02', false)).toBe('12 янв')
  })
})

describe('moscowDay', () => {
  it('is the Moscow date of a timestamp, not the UTC one', () => {
    expect(moscowDay('2026-10-29T21:30:00.000Z')).toBe('2026-10-30')
    expect(moscowDay('2026-10-29T20:59:00.000Z')).toBe('2026-10-29')
    // What the card shows for «Создана» between midnight and 03:00 in Moscow: the day it was made there.
    expect(formatDay(moscowDay('2026-10-29T21:30:00.000Z'), '2026-11-03')).toBe('30 окт')
    expect(formatDay('2026-10-29T21:30:00.000Z', '2026-11-03')).toBe('29 окт')
  })

  it('is Moscow’s New Year, not the UTC one', () => {
    expect(moscowDay('2026-12-31T21:30:00.000Z')).toBe('2027-01-01')
    expect(formatDay(moscowDay('2026-12-31T21:30:00.000Z'), '2026-11-03')).toBe('1 янв 2027')
  })

  it('leaves what is no timestamp as it is', () => {
    expect(moscowDay('вчера')).toBe('вчера')
  })
})

describe('yearIfOther', () => {
  const now = at('2026-11-03T12:00:00Z')

  it('is the Intl option for the year, only outside the current one', () => {
    expect(yearIfOther(at('2026-10-20T09:00:00Z'), now)).toEqual({})
    expect(yearIfOther(at('2027-01-12T09:00:00Z'), now)).toEqual({ year: 'numeric' })
    expect(yearIfOther(at('2025-12-31T20:59:00Z'), now)).toEqual({ year: 'numeric' })
    expect(yearIfOther(at('2025-12-31T21:00:00Z'), now)).toEqual({}) // already 2026 in Moscow
  })

  it('asks for no year for an invalid date', () => {
    expect(yearIfOther(at('not a date'), now)).toEqual({})
  })
})

describe('moscowToday', () => {
  it('is the Moscow date', () => {
    expect(moscowToday(at('2026-12-31T21:00:00Z'))).toBe('2027-01-01')
  })
})
