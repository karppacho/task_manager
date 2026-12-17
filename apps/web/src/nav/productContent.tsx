import { useMemo, useSyncExternalStore } from 'react'
import type { PeriodSelection } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { periodBounds, type PeriodValue } from '../components/period/period'
import { EmployeeProfile } from '../people/EmployeeCard'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { TeamTreePage, type TeamTreeViewState } from '../people/TeamTreePage'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import { CombinedPulsePage } from '../pulse/CombinedPulsePage'
import { OwnSettingsPage } from '../settings'
import type { NavigationContentSlots, OwnSettingsContext } from './contentSlots'
import { loadRoadmapTasks } from './historyContent'

type TreeProps = Parameters<NonNullable<NavigationContentSlots['overviewTree']>>[0]
type PulseProps = Parameters<NonNullable<NavigationContentSlots['combinedPulse']>>[0]
type SettingsProps = Parameters<NonNullable<NavigationContentSlots['ownSettings']>>[0]

const authoritySnapshot = () => sessionRevision().split('|')[0]!
const stayOnProfile = () => {}
const directoryRows = <T,>(map: ReadonlyMap<string, T>) => [...map].sort(([left], [right]) => left.localeCompare(right))

/** Clock ticks and task refreshes must not invalidate an open personal form. */
function useAccessSource({ viewer, lookup }: Pick<OwnSettingsContext, 'viewer' | 'lookup'>): object {
  const authority = useSyncExternalStore(onSessionEnded, authoritySnapshot)
  const directory = JSON.stringify({
    viewer,
    users: directoryRows(lookup.users),
    units: directoryRows(lookup.units),
    divisions: directoryRows(lookup.divisions),
    offices: directoryRows(lookup.offices),
    positions: directoryRows(lookup.positions),
  })
  return useMemo(() => ({ authority, directory }), [authority, directory])
}

function treeView(value: unknown): TeamTreeViewState | undefined {
  if (!value || typeof value !== 'object') return undefined
  const state = value as Partial<TeamTreeViewState>
  return ['active', 'review', 'done', 'cancelled'].includes(state.state ?? '')
    && typeof state.query === 'string' && typeof state.showDisabled === 'boolean'
    && Array.isArray(state.collapsedIds) && state.collapsedIds.every(id => typeof id === 'string')
    ? state as TeamTreeViewState : undefined
}

function ProductTree(props: TreeProps) {
  const accessSource = useAccessSource(props)
  const dataSource = useMemo(() => ({ accessSource, tasks: props.workspace.tasks }), [accessSource, props.workspace.tasks])
  return <TeamTreePage lookup={props.lookup} viewer={props.viewer} dataSource={dataSource} tasks={props.workspace.tasks}
    onOpenEmployee={props.onOpenEmployee} onOpenTask={props.onOpenTask}
    viewState={treeView(props.viewState)} onViewStateChange={props.onViewStateChange} />
}

function ProductPulse(props: PulseProps) {
  const selection: PeriodSelection = props.period.preset === 'all'
    ? { kind: 'all' }
    : { kind: 'range', ...periodBounds(props.period, props.lookup.today) }
  const changePeriod = (value: PeriodSelection) => {
    const next: PeriodValue = value.kind === 'all'
      ? { preset: 'all', from: '', to: '' }
      : { preset: 'custom', from: value.from, to: value.to }
    props.onPeriodChange(next)
  }
  return <CombinedPulsePage workspace={props.workspace} lookup={props.lookup} viewer={props.viewer}
    selection={selection} onPeriodChange={changePeriod} periodControl={props.periodControl} initialTab={props.initialTab}
    onOpenEmployee={props.onOpenEmployee} onOpenTask={props.onOpenTask} />
}

function ProductOwnProfile(props: OwnSettingsContext) {
  const openEmployee = useOpenEmployee()
  const accessSource = useAccessSource(props)
  return <EmployeeProfile userId={props.viewer.id} viewerId={props.viewer.id} lookup={props.lookup}
    accessSource={accessSource} onOpen={openEmployee} onChanged={props.onChanged} onClose={stayOnProfile}
    layout="page" identityHeading="h2"
    identityActions={<button type="button" className="chip" onClick={() => openEmployee(props.viewer.id)}>Моя карточка</button>} />
}

function ProductOwnSettings(props: SettingsProps) {
  const accessSource = useAccessSource(props)
  return <OwnSettingsPage {...props} revision={accessSource} />
}

/** Existing approved children; the shell continues to own routes, layers and period controls. */
export const productionContentSlots: NavigationContentSlots = {
  overviewTree: props => <ProductTree {...props} />,
  combinedPulse: props => <ProductPulse {...props} />,
  ownSettings: props => <ProductOwnSettings {...props} />,
  renderOwnProfile: props => <ProductOwnProfile {...props} />,
  loadRoadmapTasks: DEMO ? undefined : loadRoadmapTasks,
}
