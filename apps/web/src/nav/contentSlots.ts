import type { ReactNode } from 'react'
import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import type { OverviewView, SettingsTab } from './sectionRoutes'
import type { PeriodValue } from '../components/period/period'

export interface EmployeeTarget {
  employeeId: string
  tab?: 'tasks' | 'profile'
  state?: 'active' | 'review' | 'done' | 'cancelled'
  category?: 'assigned' | 'selfAssigned' | 'common' | null
}

export interface NavigationChildContext {
  viewer: UserDto
  lookup: Lookup
  workspace: WorkspaceDto
  onOpenEmployee(target: EmployeeTarget): void
  onOpenTask(taskId: string): void
  onCreateTask(input: { responsibleId: string }): void
  onBack(): void
}

export interface OwnSettingsContext {
  viewer: UserDto
  lookup: Lookup
  onChanged(updated?: UserDto): Promise<void>
}

/** C's public props, without importing its unintegrated implementation. */
export interface OwnSettingsSlotProps extends OwnSettingsContext {
  tab: SettingsTab
  onTabChange(tab: SettingsTab): void
  renderOwnProfile(context: OwnSettingsContext): ReactNode
  onSignOut(everywhere: boolean): Promise<void>
  onRequireSignIn(reason: 'password-changed' | 'session-ended'): void
  revision?: unknown
}

export interface RoadmapTaskRequest {
  period: PeriodValue
  showDone: boolean
}
export interface RoadmapTaskSnapshot {
  tasks: readonly Task[]
  context?: readonly Task[]
  /** Only a currently authorized complete result may replace the historical source. */
  complete: true
}
export type LoadRoadmapTasks = (request: RoadmapTaskRequest, signal: AbortSignal) => Promise<RoadmapTaskSnapshot>

/** Additive host boundary. Implementations are wired only on the integrator's reviewed common SHA. */
export interface NavigationContentSlots<TreeState = unknown> {
  overviewTree?: (props: NavigationChildContext & { viewState: TreeState | undefined; onViewStateChange(state: TreeState): void }) => ReactNode
  combinedPulse?: (props: NavigationChildContext & { period: PeriodValue; onPeriodChange(value: PeriodValue): void; periodControl: ReactNode; initialTab: 'pulse' | 'rating' }) => ReactNode
  ownSettings?: (props: OwnSettingsSlotProps) => ReactNode
  renderOwnProfile?: (context: OwnSettingsContext) => ReactNode
  loadRoadmapTasks?: LoadRoadmapTasks
}

export interface OverviewNavigationProps { view: OverviewView; onViewChange(view: OverviewView): void }
