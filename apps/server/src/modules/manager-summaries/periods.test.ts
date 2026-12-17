import { describe, expect, it } from 'vitest'
import { latestSummaryEvening, nextManagerSummaryWindows } from './periods'

const at = (local: string) => new Date(local + '+03:00')
const between = (after: string, through: string) => nextManagerSummaryWindows(at(after), at(through))

describe('manager summary delivery dates in Moscow', () => {
  it('switches at exactly 18:00 Moscow, excluding the previous delivery instant', () => {
    expect(latestSummaryEvening(at('2026-07-31T17:59:59.999'))).toEqual(at('2026-07-30T18:00:00'))
    expect(latestSummaryEvening(at('2026-07-31T18:00:00'))).toEqual(at('2026-07-31T18:00:00'))
    expect(between('2026-07-30T18:00:00', '2026-07-31T17:59:59.999')).toEqual([])
    expect(between('2026-07-31T18:00:00', '2026-08-02T23:00:00')).toEqual([])
  })

  it('returns a Friday week before its closing month and carries the previous weekend into the week', () => {
    const [week, month] = between('2026-07-25T09:00:00', '2026-08-05T19:00:00')
    const scheduledAt = at('2026-07-31T18:00:00')
    expect(week).toEqual({ period: 'week', from: '2026-07-27', to: '2026-07-31', scheduledAt, start: at('2026-07-24T18:00:00'), end: scheduledAt, endExclusive: false })
    expect(month).toEqual({ period: 'month', from: '2026-07-01', to: '2026-07-31', scheduledAt, start: at('2026-07-01T00:00:00'), end: scheduledAt, endExclusive: false })
  })

  it.each([
    ['2026-10-30', '2026-11-02', '2026-10-01', '2026-10-31', '2026-11-01'],
    ['2027-01-29', '2027-02-01', '2027-01-01', '2027-01-31', '2027-02-01'],
  ])('defers the weekend month ending after %s until Monday and excludes the next month', (friday, monday, from, to, nextMonth) => {
    expect(between(friday + 'T18:00:00', monday + 'T17:59:59.999')).toEqual([])
    expect(between(friday + 'T18:00:00', monday + 'T18:00:00')).toEqual([{
      period: 'month', from, to, scheduledAt: at(monday + 'T18:00:00'), start: at(from + 'T00:00:00'), end: at(nextMonth + 'T00:00:00'), endExclusive: true,
    }])
  })

  it('handles a leap-year working month end and catches up missed weeks oldest first', () => {
    const [leap] = between('2024-02-28T18:00:00', '2024-02-29T18:00:00')
    expect(leap).toMatchObject({ period: 'month', to: '2024-02-29', end: at('2024-02-29T18:00:00'), endExclusive: false })
    const missed = between('2026-07-16T18:00:00', '2026-08-01T12:00:00')
    expect(missed.map(window => window.to)).toEqual(['2026-07-17'])
    expect(nextManagerSummaryWindows(missed[0]!.scheduledAt, at('2026-08-01T12:00:00')).map(window => window.to)).toEqual(['2026-07-24'])
  })
})
