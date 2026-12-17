import type { ReactNode } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'

export const OWN_SETTINGS_TABS = ['profile', 'notifications', 'connections', 'security'] as const
export type OwnSettingsTab = typeof OWN_SETTINGS_TABS[number]
export interface OwnSettingsContext {
  viewer: UserDto
  lookup: Lookup
  onChanged(updated?: UserDto): Promise<void>
}
export interface OwnSettingsPageProps extends OwnSettingsContext {
  tab: OwnSettingsTab
  onTabChange(tab: OwnSettingsTab): void
  /** B supplies its existing own-profile form; this child never mounts an employee/admin card. */
  renderOwnProfile(context: OwnSettingsContext): ReactNode
  /** A keeps the existing logout coordinator and URL/session state. */
  onSignOut(everywhere: boolean): Promise<void>
  /** Keep this public notice outside Settings, which is unmounted when its session ends. */
  onRequireSignIn(reason: 'password-changed' | 'session-ended'): void
  revision?: unknown
}
