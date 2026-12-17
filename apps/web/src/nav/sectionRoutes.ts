import type { Section } from '../components/sections'

export type OverviewView = 'tree' | 'people' | 'places'
export type SettingsTab = 'profile' | 'notifications' | 'connections' | 'security'

const sections: readonly Section[] = ['overview', 'my', 'tasks', 'review', 'roadmap', 'people', 'team', 'settings', 'chat', 'chats', 'rating', 'pulse', 'admin', 'help']
export const parseSection = (raw: string): Section | null => sections.includes(raw as Section) ? raw as Section : null
export const parseOverviewView = (raw: string): OverviewView | null => ['tree', 'people', 'places'].includes(raw) ? raw as OverviewView : null
export const parseSettingsTab = (raw: string): SettingsTab | null => ['profile', 'notifications', 'connections', 'security'].includes(raw) ? raw as SettingsTab : null

/** Translate only structural aliases, leaving task/employee/chat/poll and legacy filter meanings intact. */
export function legacySectionAddress(search: string): Record<string, string | null> | null {
  const params = new URLSearchParams(search)
  const section = params.get('s')
  if (section === 'team') return { s: 'overview', overviewView: params.get('teamView') === 'places' ? 'places' : 'tree', teamView: null }
  if (section === 'people') {
    return { s: 'overview', overviewView: params.get('tab') === 'places' ? 'places' : params.get('tab') === 'structure' ? 'tree' : 'people', tab: null }
  }
  if ((!section || section === 'tasks') && params.get('view') === 'places') return { s: 'overview', overviewView: 'places', view: null }
  return null
}

/** Preserve non-owned query state when a task layer restores an older history entry. */
export const NAVIGATION_QUERY_FIELDS = ['overviewView', 'settingsTab', 'pulseTab', 'period', 'periodFrom', 'periodTo', 'roadmapPeriod', 'roadmapFrom', 'roadmapTo', 'taskCategory', 'dueFrom', 'dueTo', 'duePeriod'] as const
