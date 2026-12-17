import { canSeeAdminSection, canSeeJournal, hasRight, type AdminRight, type RightsHolder, type UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'

// The tabs of «Администрирование» and who gets which: each tab is for the holders of the right it serves.

export type AdminTab = 'users' | 'directions' | 'rights' | 'places' | 'disabled' | 'groups' | 'journal'

/** What every tab gets from the page. */
export interface TabProps {
  lookup: Lookup
  /** Who is looking: the signed-in user, in the demo the person chosen in «Смотреть как». */
  viewer: UserDto
  /** Loads the workspace again after a change (the directory, the rights of the viewer). */
  onChanged: () => Promise<void>
}

export interface TabInfo {
  id: AdminTab
  label: string
  /** The right that opens the tab (the journal's is canSeeJournal: the same right 10). */
  right?: AdminRight
}

export const ADMIN_TABS: readonly TabInfo[] = [
  { id: 'users', label: 'Пользователи и доступ' },
  { id: 'directions', label: 'Настройки направлений' },
  { id: 'rights', label: 'Права отделов', right: 'grant_rights' },
  { id: 'places', label: 'Структура компании', right: 'manage_units' },
  { id: 'disabled', label: 'Отключённые', right: 'block' },
  { id: 'groups', label: 'Группы', right: 'manage_groups' },
  { id: 'journal', label: 'Журнал', right: 'grant_rights' },
]

/** The tabs this viewer sees, in the fixed order; none for someone who holds none of the rights (the section is hidden then). */
export function adminTabsFor(viewer: RightsHolder): TabInfo[] {
  return ADMIN_TABS.filter((tab) => tab.id === 'users' ? canSeeAdminSection(viewer)
    : tab.id === 'directions' ? viewer.role === 'owner' || viewer.isAdmin
    : tab.id === 'journal' ? canSeeJournal(viewer) : tab.right !== undefined && hasRight(viewer, tab.right))
}

/** The tab to show: the one asked for if the viewer has it, otherwise the first of theirs; null when they have none. */
export function currentTab(tabs: readonly TabInfo[], requested: AdminTab | null): AdminTab | null {
  return tabs.find((tab) => tab.id === requested)?.id ?? tabs[0]?.id ?? null
}
