import { describe, expect, it } from 'vitest'
import { formatDayLabel } from './text'

const at = (iso: string) => new Date(iso)

describe('formatDayLabel', () => {
  const now = at('2026-11-03T12:00:00Z')

  it('says «Сегодня» and «Вчера», and writes a day of this year without its year, as it always did', () => {
    expect(formatDayLabel('2026-11-03T08:00:00Z', now)).toBe('Сегодня')
    expect(formatDayLabel('2026-11-02T08:00:00Z', now)).toBe('Вчера')
    expect(formatDayLabel('2026-10-23T08:00:00Z', now)).toBe('23 октября')
    expect(formatDayLabel('2026-01-01T08:00:00Z', now)).toBe('1 января')
  })

  it('adds the year to a day of another year', () => {
    expect(formatDayLabel('2025-10-23T08:00:00Z', now)).toMatch(/^23 октября 2025/)
    expect(formatDayLabel('2027-02-01T08:00:00Z', now)).toMatch(/^1 февраля 2027/)
  })

  it('takes the year in Moscow time: the turn of the year comes at 21:00 UTC', () => {
    // 23:59 on 31 December in Moscow: still 2026 there, so a day of December 2026 has no year.
    expect(formatDayLabel('2026-12-20T08:00:00Z', at('2026-12-31T20:59:00Z'))).toBe('20 декабря')
    // 00:01 on 1 January 2027: the same day now belongs to the year before.
    expect(formatDayLabel('2026-12-20T08:00:00Z', at('2026-12-31T21:01:00Z'))).toMatch(/^20 декабря 2026/)
  })
})
