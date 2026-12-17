import { afterEach, describe, expect, it, vi } from 'vitest'
import { isOtherYear, isOverdue, moscowParts, reminderOffsets } from './dates'
import { makeTask } from './testing'

const at = (iso: string) => new Date(iso)

describe('moscowParts', () => {
  it('shifts UTC by +3 hours across midnight', () => {
    expect(moscowParts(at('2026-11-10T20:59:00Z'))).toEqual({ date: '2026-11-10', time: '23:59:00.000' })
    expect(moscowParts(at('2026-11-10T21:01:00Z'))).toEqual({ date: '2026-11-11', time: '00:01:00.000' })
  })
})

describe('isOtherYear', () => {
  const NOW = at('2026-11-03T12:00:00Z')

  afterEach(() => vi.useRealTimers())

  it('keeps the year off a date of the current year and puts it on any other', () => {
    expect(isOtherYear('2026-01-01', NOW)).toBe(false)
    expect(isOtherYear('2026-12-31', NOW)).toBe(false)
    expect(isOtherYear('2027-01-01', NOW)).toBe(true)
    expect(isOtherYear('2025-12-31', NOW)).toBe(true)
    expect(isOtherYear('2028-06-01', NOW)).toBe(true)
  })

  it('reads an instant in Moscow time: the year turns at 21:00 UTC on 31 December', () => {
    expect(isOtherYear(at('2026-12-31T20:59:00Z'), NOW)).toBe(false) // 23:59 on 31 Dec in Moscow
    expect(isOtherYear(at('2026-12-31T21:00:00Z'), NOW)).toBe(true) // 00:00 on 1 Jan 2027 in Moscow
    expect(isOtherYear('2026-12-31T21:30:00.000Z', NOW)).toBe(true) // the same instant as the ISO string the server sends
    expect(isOtherYear('2025-12-31T21:00:00.000Z', NOW)).toBe(false) // 00:00 on 1 Jan 2026 in Moscow
  })

  it('compares with Moscow now: still 2026 in Moscow for the last three hours of the year in UTC', () => {
    expect(isOtherYear('2027-01-01', at('2026-12-31T20:59:00Z'))).toBe(true)
    expect(isOtherYear('2027-01-01', at('2026-12-31T21:01:00Z'))).toBe(false)
    expect(isOtherYear('2026-12-31', at('2026-12-31T21:01:00Z'))).toBe(true)
  })

  it('takes today as a Moscow date too, the way the screens hold it', () => {
    expect(isOtherYear('2027-03-01', '2026-11-03')).toBe(true)
    expect(isOtherYear('2026-03-01', '2026-11-03')).toBe(false)
    expect(isOtherYear(at('2027-03-01T10:00:00Z'), '2027-01-01')).toBe(false)
  })

  it('asks for no year when either side is no date', () => {
    expect(isOtherYear('вчера', NOW)).toBe(false)
    expect(isOtherYear('', NOW)).toBe(false)
    expect(isOtherYear(at('not a date'), NOW)).toBe(false)
    expect(isOtherYear('2027-01-01', 'вчера')).toBe(false)
  })

  it('compares with the real clock by default', () => {
    vi.useFakeTimers()
    vi.setSystemTime(at('2026-12-31T20:59:00Z'))
    expect(isOtherYear('2027-01-01')).toBe(true)
    vi.setSystemTime(at('2026-12-31T21:01:00Z'))
    expect(isOtherYear('2027-01-01')).toBe(false)
  })
})

describe('isOverdue', () => {
  describe('date only (due 2026-11-10)', () => {
    const task = makeTask({ dueDate: '2026-11-10', dueTime: null, status: 'in_progress' })

    it.each<[string, boolean]>([
      ['2026-11-09T20:59:00Z', false], // 23:59 Moscow, the day before
      ['2026-11-09T21:01:00Z', false], // 00:01 Moscow on the due day
      ['2026-11-10T12:00:00Z', false],
      ['2026-11-10T20:59:00Z', false], // 23:59 Moscow on the due day
      ['2026-11-10T21:00:00Z', true], // 00:00 Moscow the next day
      ['2026-11-10T21:01:00Z', true],
      ['2026-12-01T00:00:00Z', true],
    ])('now %s -> %s', (now, expected) => {
      expect(isOverdue(task, at(now))).toBe(expected)
    })
  })

  describe('with dueTime 18:00 Moscow (15:00 UTC)', () => {
    const task = makeTask({ dueDate: '2026-11-10', dueTime: '18:00', status: 'new' })

    it.each<[string, boolean]>([
      ['2026-11-09T16:00:00Z', false], // the day before, later in the day
      ['2026-11-10T14:59:00Z', false],
      ['2026-11-10T15:00:00Z', false], // exactly at the deadline
      ['2026-11-10T15:00:01Z', true],
      ['2026-11-10T15:01:00Z', true],
      ['2026-11-10T22:00:00Z', true], // next Moscow day
    ])('now %s -> %s', (now, expected) => {
      expect(isOverdue(task, at(now))).toBe(expected)
    })
  })

  it('dueTime 23:59 near Moscow midnight', () => {
    const task = makeTask({ dueDate: '2026-11-10', dueTime: '23:59' })
    expect(isOverdue(task, at('2026-11-10T20:58:59Z'))).toBe(false)
    expect(isOverdue(task, at('2026-11-10T20:59:30Z'))).toBe(true)
  })

  it('a done task is never overdue', () => {
    const task = makeTask({ dueDate: '2026-11-10', status: 'done', cancelled: false })
    expect(isOverdue(task, at('2027-01-01T00:00:00Z'))).toBe(false)
  })
})

describe('reminderOffsets', () => {
  it('a week as 5 working days, then 1 day, then at overdue', () => {
    expect(reminderOffsets.beforeDays.map((r) => r.days)).toEqual([5, 1])
    expect(reminderOffsets.beforeDays[0]?.workingDaysOnly).toBe(true)
    expect(reminderOffsets.atOverdue).toBe(true)
  })
})
