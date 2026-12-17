import { describe, expect, it } from 'vitest'
import { MENU_SECTIONS, menuSection } from '../components/sections'
import { legacySectionAddress, parseOverviewView, parseSection, parseSettingsTab } from './sectionRoutes'

describe('navigation v2 addresses', () => {
  it('keeps eleven ordered entries and groups historical destinations', () => {
    expect(MENU_SECTIONS).toEqual(['overview', 'my', 'tasks', 'review', 'roadmap', 'chat', 'chats', 'pulse', 'admin', 'help', 'settings'])
    expect(menuSection('rating')).toBe('pulse')
    expect(menuSection('people')).toBe('overview')
    expect(parseSection('team')).toBe('team')
    expect(parseSection('unknown')).toBeNull()
  })
  it.each([
    ['?s=people', 'people'], ['?s=people&tab=structure', 'tree'], ['?s=people&tab=places', 'places'],
    ['?s=team&teamView=tree', 'tree'], ['?s=team&teamView=places', 'places'], ['?view=places', 'places'],
  ])('moves %s to the corresponding overview without dropping unrelated context', (search, view) => {
    const url = new URLSearchParams(search + '&task=t&employee=e&q=old&from=2020-01-01&due=week')
    for (const [key, value] of Object.entries(legacySectionAddress('?' + url)!)) value === null ? url.delete(key) : url.set(key, value)
    expect(url.get('s')).toBe('overview')
    expect(url.get('overviewView')).toBe(view)
    expect(['task', 'employee', 'q', 'from', 'due'].map(key => url.get(key))).toEqual(['t', 'e', 'old', '2020-01-01', 'week'])
  })
  it('leaves direct task, review, rating and push URLs alone', () => {
    for (const search of ['?task=t', '?s=review&reviewQ=test', '?s=rating&poll=p', '?s=pulse&at=2020-01-01', '?chat=c&notifications=1']) expect(legacySectionAddress(search)).toBeNull()
    expect(parseOverviewView('places')).toBe('places')
    expect(parseOverviewView('unsafe')).toBeNull()
    expect(parseSettingsTab('security')).toBe('security')
  })
})
