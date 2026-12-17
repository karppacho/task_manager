import { describe, expect, it } from 'vitest'
import { UpdateCompanySettingsInput } from './company-settings'

describe('company settings input', () => {
  it('trims a real company name without interpreting branding or organization IDs', () => {
    expect(UpdateCompanySettingsInput.parse({ displayName: '  Компания «Северный маршрут»  ' }))
      .toEqual({ displayName: 'Компания «Северный маршрут»' })
  })
  it('rejects empty, invisible, control, oversized and undeclared fields', () => {
    for (const displayName of ['', '   ', '\u200b\u2060', '\u2063', '\u115f\u3164\ufe0f', '\tName\n', 'Company\nName', 'A\u0000B', 'x'.repeat(161)]) {
      expect(UpdateCompanySettingsInput.safeParse({ displayName }).success, JSON.stringify(displayName)).toBe(false)
    }
    expect(UpdateCompanySettingsInput.safeParse({ displayName: 'Name', companyId: 'other' }).success).toBe(false)
    expect(UpdateCompanySettingsInput.parse({ displayName: 'x'.repeat(160) }).displayName).toHaveLength(160)
  })
})
