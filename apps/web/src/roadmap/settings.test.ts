import { describe, expect, it } from 'vitest'
import { GROUPINGS, SCALES } from './layout'
import { pickChoice } from './settings'

describe('pickChoice', () => {
  it('takes a stored value that is allowed', () => {
    expect(pickChoice('months', SCALES, 'weeks')).toBe('months')
    expect(pickChoice('unit', GROUPINGS, 'responsible')).toBe('unit')
  })

  it('falls back on nothing stored, a stale value or an edit by hand', () => {
    expect(pickChoice(null, SCALES, 'weeks')).toBe('weeks')
    expect(pickChoice('years', SCALES, 'weeks')).toBe('weeks')
    expect(pickChoice('', GROUPINGS, 'responsible')).toBe('responsible')
    expect(pickChoice('MONTHS', SCALES, 'weeks')).toBe('weeks')
  })
})
