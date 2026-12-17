import { describe, expect, it } from 'vitest'
import { formatUploaded } from './attachments/Attachments'
import { dayLabel } from './notifications/NotificationFeed'
import { formatStamp } from './pwa/OfflineBanner'

// The small places that print a date by themselves: a day outside the current year (Moscow) carries its year, the texts of this year stay.
// Moments are taken at midday UTC, so the day is the same in every time zone a test machine may be in.

const now = new Date('2026-11-03T12:00:00Z')
const at = (iso: string) => new Date(iso)

describe('the offline banner’s stamp', () => {
  it('is the time for today, the day and the time for another day of this year, with the year for another year', () => {
    expect(formatStamp(at('2026-11-03T09:00:00Z'), now)).toMatch(/^\d\d:\d\d$/)
    expect(formatStamp(at('2026-10-27T12:00:00Z'), now)).toMatch(/^27\.10, \d\d:\d\d$/)
    expect(formatStamp(at('2025-03-10T12:00:00Z'), now)).toMatch(/^10\.03\.2025, \d\d:\d\d$/)
    expect(formatStamp(at('2027-03-10T12:00:00Z'), now)).toMatch(/^10\.03\.2027, \d\d:\d\d$/)
  })
})

describe('the notification feed’s day headings', () => {
  it('say «Сегодня» and «Вчера», name a day of this year, and add the year to a day of another', () => {
    expect(dayLabel('2026-11-03', now)).toBe('Сегодня')
    expect(dayLabel('2026-11-02', now)).toBe('Вчера')
    expect(dayLabel('2026-10-23', now)).toBe('23 октября')
    expect(dayLabel('2025-10-23', now)).toMatch(/^23 октября 2025/)
    expect(dayLabel('2027-01-02', now)).toMatch(/^2 января 2027/)
  })

  it('count «the current year» in Moscow time', () => {
    expect(dayLabel('2026-12-20', at('2026-12-31T20:59:00Z'))).toBe('20 декабря')
    expect(dayLabel('2026-12-20', at('2026-12-31T21:01:00Z'))).toMatch(/^20 декабря 2026/)
  })
})

describe('the attachments’ upload time', () => {
  it('is «27 окт., 15:00» in Moscow time for this year and has the year for another', () => {
    expect(formatUploaded(at('2026-10-27T12:00:00Z'), now)).toMatch(/^27 окт\.?,? 15:00$/)
    expect(formatUploaded(at('2025-10-27T12:00:00Z'), now)).toMatch(/^27 окт\.?,? 2025.*15:00$/)
  })
})
