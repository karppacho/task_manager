import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { canAssign, canSeeAdminSection, hasRight, isHelpTopic, type HelpTopic, type Task, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { DEMO, api, serverApi } from '../api'
import { errorMessage, isUnauthorized } from '../api/errors'
import { UnconfirmedSessionError } from '../api/http'
import { AppActionsProvider, type AppActions } from '../appActions'
import { useClock } from '../clock'
import { clearDrafts, newTaskDraftKey, purgeTaskDrafts, reconcileTaskDrafts } from '../drafts'
import { ensureTask, openResult, useExtraTasks } from '../extraTasks'
import { taskWasRemoved, useContentGeneration } from '../personalData'
import { arrivesWithoutFamily, changeExtra, changeList, listChangeOf, MissedEvents, replay } from '../liveTasks'
import { forgetPlace } from '../routes'
import { buildLookup, canViewerSee, resolveTask, findUser, fullName, type Lookup } from '../workspace'
import { AdminPage } from '../admin/AdminPage'
import { RoadmapPage } from '../roadmap/RoadmapPage'
import { RatingPage } from './RatingPage'
import { Sidebar, type Section } from './Sidebar'
import { menuSection, SECTION_TITLES } from './sections'
import { activeTaskCounts } from './activeTaskCounts'
import { askHotFor } from './HotRequests'
import { TaskForm, newTaskValues, toCreateInput } from './TaskForm'
import { TaskPanel } from './TaskPanel'
import { TasksPage } from './TasksPage'
import { ReviewPage } from './ReviewPage'
import { personalReviewQueue } from './reviewQueue'
import { matchesTaskListScope } from './taskListScope'
import { NAVIGATION_QUERY_FIELDS, legacySectionAddress, parseOverviewView, parseSection, parseSettingsTab, type OverviewView, type SettingsTab } from '../nav/sectionRoutes'
import type { NavigationChildContext, NavigationContentSlots } from '../nav/contentSlots'
import { PeriodControl } from './period/PeriodControl'
import { parsePeriodPreset, type PeriodPreset, type PeriodValue } from './period/period'
import { useOpenEmployeeTarget } from '../people/EmployeeCardHost'
import { EmployeePageView } from '../offices/EmployeePage'
import { employeeTarget, type EmployeeTarget } from '../people/employeeNavigation'
import { employeeAddress, initialEmployeeFrames, parseEmployeeTab, parseEmployeeState, parseEmployeeCategory, type EmployeeFrame } from '../nav/employeeAddress'
import { productionContentSlots } from '../nav/productContent'
import { OLD_VIEW_KEY, VIEW_KEY, effectiveView, initialView, loadSetting, movedPlacesAddress, parseView, saveSetting, type TasksView } from './tasksView'
import { CheckPageButton, Sheet } from './ui'
import { canSeePlaces } from '../offices/visibility'
import { EmployeeCardHost, PeoplePage, type PeopleTab } from '../people'
import { closeAllLayers, closeTopLayer, holdScroll, useBackNavigation, useLayer, useLayers } from '../nav'
import { onAppLink, readParam, useUrlState, writeParams } from '../urlState'
import { InstallCard, LinkNotice, OfflineBanner, PushSettings, type LinkNoticeKind } from '../pwa'
import { createSeenIds, dropPendingLink, takePendingLink } from '../pwa/pendingLink'
import { reportLink } from '../pwa/diagnostics'
import { acceptWorkspaceResponse, useWorkspaceFreshness, workspaceFreshness, workspaceStale } from '../pwa/freshness'
import { useOnline } from '../pwa/useOnline'
import { SNAPSHOT_UPDATED } from '../pwa/shared'
import { endSession, isCurrentSession, sessionRevision } from '../pwa/session'
import { beginLocalLogout } from '../pwa/logout'
import { ChatsPage, GeneralChatPage, useLive, useUnread } from '../chat'
import { DAILY_REPORTS_CHAT } from '../chat/dailyReportsApi'
import { NotificationBell, NotificationFeed, NotificationPrefs, useNotifications } from '../notifications'
import { AttentionProvider } from '../tasks/attention/context'
import { PersonBadgesProvider } from './personBadges'
import { HelpPage } from '../help/HelpPage'
import { TourProvider } from '../help/engine/TourHost'
import type { TourAction } from '../help/engine/types'
import { OnboardingOffer } from '../help/onboarding/OnboardingOffer'
import { SampleTask } from '../help/sample/SampleTask'
import { PulsePage } from '../pulse/PulsePage'
import { useDivisionFilters, writeDivisionFilters } from '../structure/useDivisionFilters'

/**
 * A link from a push, the service worker or openAppLink: `?task=<id>`, `?chat=general`, `?chat=<chat id>` (group or direct), `?notifications=1`
 * or `?poll=1` (the colleague poll on the «Рейтинг» page). `?task=<id>&attach=1` (from the AI assistant) opens the task on its files.
 */
interface AppLink {
  taskId: string | null
  attach: boolean
  chat: boolean
  /** A group or direct chat. */
  chatId: string | null
  feed: boolean
  poll: boolean
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseLink(href: string): AppLink {
  const params = new URL(href, window.location.origin).searchParams
  return {
    taskId: params.get('task'),
    attach: params.get('attach') === '1',
    chat: params.get('chat') === 'general',
    chatId: UUID.test(params.get('chat') ?? '') ? params.get('chat') : null,
    feed: params.has('notifications'),
    poll: params.has('poll'),
  }
}

/** Both lead to the same screen (the files pointer aside). */
function sameLink(a: AppLink, b: AppLink): boolean {
  return a.taskId === b.taskId && a.chatId === b.chatId && a.chat === b.chat && a.feed === b.feed && a.poll === b.poll
}

/** Where a followed link came from: a push (its message, the mailbox, the page it opened) or the app itself. */
type LinkVia = 'message' | 'mailbox' | 'start' | 'app'

const LIVE_RELOAD_DEBOUNCE_MS = 300
/** How long after closing layers the history may still go back and bring an older address (nav/layers.ts waits up to 1.5 s for it). */
const ADDRESS_SETTLE_MS = 2000

/** Loads the workspace (mock in the demo, GET /api/workspace otherwise) and lays out the app. */
export function MainScreen({ onSignedOut, initialLoad, contentSlots = productionContentSlots }: { onSignedOut: (reason?: 'password-changed' | 'session-ended') => void; initialLoad?: Promise<WorkspaceDto>; contentSlots?: NavigationContentSlots }) {
  const [workspace, setWorkspace] = useState<WorkspaceDto | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const freshness = useWorkspaceFreshness()
  const online = useOnline()
  const connectedRef = useRef(false)
  const loadId = useRef(0)
  const startupLoad = useRef(initialLoad)
  // Tasks that came in live while the list was being loaded are laid over it: what it brings was read before they came (liveTasks.ts).
  const missed = useRef(new MissedEvents())
  // The list as last drawn, for an event to see whether the task it brings comes without its family (arrivesWithoutFamily).
  const drawn = useRef(workspace)
  useEffect(() => {
    drawn.current = workspace
  })

  /** Loads again and hands back what came (null on a failure, which shows as the error note). */
  const refetch = useCallback(async (): Promise<WorkspaceDto | null> => {
    const id = ++loadId.current
    const revision = sessionRevision()
    const watch = missed.current.watch()
    try {
      const loading = startupLoad.current ?? api.loadWorkspace()
      startupLoad.current = undefined
      const received = await loading
      if (id !== loadId.current || (!DEMO && !isCurrentSession(revision))) return null
      const next = replay({ ...received, tasks: received.tasks.filter((task) => !taskWasRemoved(task.id)) }, watch.caught())
      acceptWorkspaceResponse(received)
      setWorkspace(next)
      setLoadError(null)
      if (!DEMO && !connectedRef.current) workspaceStale()
      return next
    } catch (error) {
      if (id !== loadId.current || (!DEMO && !isCurrentSession(revision))) return null
      setLoadError(error)
      if (!DEMO) workspaceStale()
      return null
    } finally {
      watch.stop()
    }
  }, [])
  const reload = useCallback(async () => {
    await refetch()
  }, [refetch])

  // «Отделы и офисы» was a tab of «Сотрудники» until 30.10: its old address opens the view «Отделы» of «Задачи». Rewritten before
  // the screen reads the address — Shell waits for the workspace, which this very effect flush starts loading.
  useEffect(() => {
    const moved = movedPlacesAddress(window.location.search)
    if (moved) writeParams(moved)
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  // Live: the list is loaded again only when an event cannot say what changed (who sees which task, the directory, a reconnection).
  // A burst of such events costs one reload.
  const reloadTimer = useRef<number | undefined>(undefined)
  const reloadSoon = useCallback(() => {
    window.clearTimeout(reloadTimer.current)
    reloadTimer.current = window.setTimeout(() => void reload(), LIVE_RELOAD_DEBOUNCE_MS)
  }, [reload])
  useEffect(() => () => window.clearTimeout(reloadTimer.current), [])

  // «Сегодня», «Завтра» and «Просрочено» follow the clock: a screen left open over midnight (or a tab that was hidden) moves on by itself.
  const now = useClock()
  // Tasks the list has not got (an old one from a link, the archive; «Долг» 16): kept apart, so a reload of the list keeps them.
  const { extra, keep: keepTasks, update: updateExtra } = useExtraTasks()
  const content = useContentGeneration()
  const previousContent = useRef(content)
  useEffect(() => {
    if (previousContent.current === content) return
    previousContent.current = content
    // Reconnection can miss permanent events. Archive/search extras must be revalidated too.
    updateExtra(() => new Map())
    if (drawn.current) void reconcileTaskDrafts(drawn.current.me.id, api.tasksByIds).catch(() => {})
    loadId.current++
    reloadSoon()
  }, [content, reloadSoon, updateExtra])
  // Live: a task someone created or changed is put in its place, one task and no reload; a task chat's counter moves by one (liveTasks.ts).
  // `now` above is what moves «Сегодня» and the overdue marks, since the list is loaded rarely now.
  const connected = useLive(
    (event) => {
      if (event.type === 'task.removed' && !event.permanent && drawn.current) purgeTaskDrafts([event.taskId], undefined, drawn.current.me.id)
      const change = listChangeOf(event)
      if (!change) return
      if (change.kind === 'reload') return reloadSoon()
      // A task new to the list with its subtasks or without its parent (an old one back in work): the server lays out the family.
      if (change.kind === 'put' && drawn.current && arrivesWithoutFamily(drawn.current, change.task)) return reloadSoon()
      missed.current.note(change)
      setWorkspace((current) => (current ? changeList(current, change) : current))
      updateExtra((current) => changeExtra(current, change))
    },
    { onReconnect: reloadSoon },
  )
  connectedRef.current = connected
  useEffect(() => {
    if (DEMO) return
    if (!connected || !online) workspaceStale()
    else if (workspaceFreshness().stale) reloadSoon()
  }, [connected, online, reloadSoon])
  // navigator.onLine may remain true while the server is unavailable. Retry stale snapshots as well as initial failures.
  useEffect(() => {
    if (DEMO) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    let disposed = false
    const needsRetry = freshness.stale || loadError != null
    const schedule = () => {
      clearTimeout(timer)
      if (!disposed && needsRetry && document.visibilityState === 'visible') timer = setTimeout(() => void retry(), 30_000)
    }
    const retry = async () => {
      clearTimeout(timer)
      if (disposed || running || document.visibilityState !== 'visible') return
      running = true
      try { await reload() } finally { running = false; schedule() }
    }
    const onVisibility = () => {
      clearTimeout(timer)
      if (document.visibilityState === 'visible') void retry()
    }
    const onMessage = (event: MessageEvent) => { if (event.data?.type === SNAPSHOT_UPDATED) retry() }
    schedule()
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', onVisibility)
    navigator.serviceWorker?.addEventListener('message', onMessage)
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', onVisibility)
      navigator.serviceWorker?.removeEventListener('message', onMessage)
    }
  }, [freshness.stale, loadError, reload])
  const lookup = useMemo(() => (workspace ? buildLookup(workspace, now, extra) : null), [workspace, now, extra])

  if (!workspace || !lookup) {
    if (!loadError) return <p className="app-message">Загрузка…</p>
    return (
      <div className="app-message">
        <p>Не удалось загрузить задачи. {errorMessage(loadError)}</p>
        <CheckPageButton error={loadError} className="btn btn-primary" />
        <button type="button" className="btn btn-secondary" onClick={() => void reload()}>
          Повторить
        </button>
      </div>
    )
  }
  return (
    <AttentionProvider key={workspace.me.id}>
      <PersonBadgesProvider workspace={workspace}>
      <Shell
        workspace={workspace}
        lookup={lookup}
        reload={reload}
        keepTasks={keepTasks}
        refreshError={loadError}
        onSignedOut={onSignedOut}
        contentSlots={contentSlots}
      />
      </PersonBadgesProvider>
    </AttentionProvider>
  )
}

interface ShellProps {
  workspace: WorkspaceDto
  lookup: Lookup
  reload: () => Promise<void>
  /** Adds tasks the list has not got to what the screen knows (extraTasks.ts). */
  keepTasks: (tasks: readonly Task[]) => void
  refreshError: unknown
  onSignedOut: (reason?: 'password-changed' | 'session-ended') => void
  contentSlots?: NavigationContentSlots
}

/** Runs inside the existing employee-card provider; dependent pages use the same real navigation callback. */
function NavigationChildHost({ context, render }: {
  context: Omit<NavigationChildContext, 'onOpenEmployee'>
  render: (context: NavigationChildContext) => ReactNode
}) {
  const openEmployee = useOpenEmployeeTarget()
  return <>{render({ ...context, onOpenEmployee: target => openEmployee(employeeTarget(target.employeeId, target)) })}</>
}

function Shell({ workspace, lookup, reload, keepTasks, refreshError, onSignedOut, contentSlots }: ShellProps) {
  const [viewerId, setViewerId] = useState(workspace.me.id)
  // Real mode: the viewer is the signed-in user and the server already filtered the tasks.
  const viewer = DEMO ? (lookup.users.get(viewerId) ?? workspace.me) : workspace.me
  // «Администрирование» is for those holding a right it serves (in the demo, the person chosen in «Смотреть как»).
  const showAdmin = canSeeAdminSection(viewer)
  // Section, unit, open task and the people tab live in the address: F5 brings back the same screen.
  const [addressSection, setSection] = useUrlState<Section>('s', 'tasks', parseSection)
  // An address (or a section left open when the right was taken away) that names «Администрирование» for someone it is not for shows the board.
  const section: Section = addressSection === 'admin' && !showAdmin ? 'tasks' : addressSection
  // Kept in Shell (and in its Back snapshot), independently of the legacy task-list search `q`.
  const [reviewQuery, setReviewQuery] = useUrlState<string>('reviewQ', '')
  const [peopleTab, setPeopleTab] = useUrlState<PeopleTab>('tab', 'list', (raw) => (raw === 'structure' ? raw : null))
  const [overviewView, setOverviewView] = useUrlState<OverviewView>('overviewView', 'tree', parseOverviewView)
  const [settingsTab, setSettingsTab] = useUrlState<SettingsTab>('settingsTab', 'profile', parseSettingsTab)
  const [analyticsPreset, setAnalyticsPreset] = useUrlState<PeriodPreset>('period', DEMO ? 'last30' : 'week', parsePeriodPreset)
  const [analyticsFrom, setAnalyticsFrom] = useUrlState<string>('periodFrom', '')
  const [analyticsTo, setAnalyticsTo] = useUrlState<string>('periodTo', '')
  const analyticsPeriod: PeriodValue = { preset: analyticsPreset, from: analyticsFrom, to: analyticsTo }
  const chooseAnalyticsPeriod = (value: PeriodValue) => {
    setAnalyticsPreset(value.preset)
    setAnalyticsFrom(value.from)
    setAnalyticsTo(value.to)
    writeParams({ period: value.preset, periodFrom: value.from, periodTo: value.to })
  }
  const [overviewTreeState, setOverviewTreeState] = useState<unknown>()
  const navigationFields = useRef<Record<string, string | null>>(Object.fromEntries(NAVIGATION_QUERY_FIELDS
    .filter(key => contentSlots?.combinedPulse || !['period', 'periodFrom', 'periodTo'].includes(key))
    .map(key => [key, readParam(key)])))
  const rememberNavigationFields = useCallback((values: Record<string, string | null>) => {
    navigationFields.current = { ...navigationFields.current, ...values }
  }, [])
  useLayoutEffect(() => {
    if (contentSlots?.combinedPulse) rememberNavigationFields({ period: analyticsPreset, periodFrom: analyticsFrom, periodTo: analyticsTo })
  }, [analyticsPreset, analyticsFrom, analyticsTo, contentSlots?.combinedPulse, rememberNavigationFields])
  // Every section entry point shares this address rule; preserve the selected people tab for a later return.
  useLayoutEffect(() => {
    writeParams({ tab: section === 'people' && peopleTab !== 'list' ? peopleTab : null })
  }, [section, peopleTab])
  // The view of «Задачи» (tasksView.ts): in the address, the view last chosen on the switch for when it says nothing. «Отделы» is
  // for those who see that screen (offices/visibility.ts); anyone else gets «Канбан» (in the demo, after «Смотреть как»).
  // '' — the address names no view. Every switch writes its view, the default one too: a switch that is not remembered (the menu's
  // department, «Открыть задачи →») may show the default of this visit while the device remembers another, and F5 must bring back
  // what is on the screen.
  const placesVisible = canSeePlaces(viewer, lookup)
  const [viewFallback] = useState(() => {
    const stored = loadSetting(VIEW_KEY)
    const old = loadSetting(OLD_VIEW_KEY)
    if (DEMO && !stored && !old && window.innerWidth >= 1100) return 'board'
    return initialView(stored, old, placesVisible)
  })
  const [viewParam, setViewParam] = useUrlState<TasksView | ''>('view', '', parseView)
  const view = effectiveView(viewParam || viewFallback, placesVisible)
  useLayoutEffect(() => {
    const moved = legacySectionAddress(window.location.search)
      ?? (addressSection === 'tasks' && view === 'places' ? { s: 'overview', overviewView: 'places', view: null } : null)
    if (!moved) return
    if (moved.overviewView === 'places' && !placesVisible && (addressSection === 'tasks' || addressSection === 'people')) {
      setSection('tasks')
      setViewParam('board')
      writeParams({ s: null, tab: null, view: 'board', overviewView: null })
      return
    }
    setSection('overview')
    setOverviewView(parseOverviewView(moved.overviewView ?? '') ?? 'tree')
    if ('view' in moved) setViewParam('')
    writeParams(moved)
  }, [addressSection, view, viewParam, placesVisible, setSection, setOverviewView, setViewParam])
  /** The switch; only its choice is remembered on this device (the menu and «Открыть задачи →» switch without it). */
  const chooseView = useCallback(
    (next: TasksView) => {
      saveSetting(VIEW_KEY, next)
      setViewParam(next)
    },
    [setViewParam],
  )
  // «Задачи» switched to «Отделы» or away from them (the switch, the menu's department, «Открыть задачи →») show the new view from
  // its top. With a level of «Отделы» open the layers then step back in history, and the browser would put the cards' scroll onto
  // the board: the top is held past that popstate.
  const shownView = useRef(view)
  useLayoutEffect(() => {
    const was = shownView.current
    shownView.current = view
    return section === 'tasks' && was !== view && (was === 'places' || view === 'places') ? holdScroll(0) : undefined
  }, [view, section])
  // Another section opens from its top. On a phone the menu closes by a step back in history, and the browser would put the scroll
  // of the section before onto the new one (a page scrolled in «Помощь» left «Задачи» halfway down, under the top bar).
  const shownSection = useRef(section)
  useLayoutEffect(() => {
    const was = shownSection.current
    shownSection.current = section
    return was !== section ? holdScroll(0) : undefined
  }, [section])
  // «Помощь» opens on the questions of the section the person was in (`?s=help&topic=<section>`).
  const [helpTopic, setHelpTopic] = useUrlState<HelpTopic>('topic', 'tasks', (raw) => (isHelpTopic(raw) ? raw : null))
  const unread = useUnread()
  const [unitParam, setUnitParam] = useUrlState<string>('unit', '')
  const unitId = unitParam && lookup.units.has(unitParam) ? unitParam : null
  const divisionFilters = useDivisionFilters(lookup)
  const [structureNotice, setStructureNotice] = useState('')
  const setUnitId = useCallback((id: string | null) => setUnitParam(id ?? ''), [setUnitParam])
  // The responsible the board is narrowed to. It is kept here, like the unit, so that another screen can open «Задачи» on one
  // person (appActions.openTasksFor) and the address survives Back (rewriteAddress).
  const [respParam, setRespParam] = useUrlState<string>('resp', '', (raw) => {
    const first = raw.split(',')[0] ?? ''
    return lookup.users.has(first) ? first : null
  })
  const [taskParam, setTaskParam] = useUrlState<string>('task', '')
  const openTaskId = taskParam || null
  const [discussionTaskId, setDiscussionTaskId] = useState<string | null>(null)
  const setOpenTaskId = useCallback((id: string | null, focusDiscussion = false) => {
    setDiscussionTaskId(focusDiscussion ? id : null)
    setTaskParam(id ?? '')
  }, [setTaskParam])
  const [employeeId, setEmployeeId] = useUrlState<string>('employee', '')
  const [employeeTab, setEmployeeTab] = useUrlState<EmployeeTarget['tab']>('employeeTab', 'tasks', parseEmployeeTab)
  const [employeeState, setEmployeeState] = useUrlState<EmployeeTarget['state']>('employeeState', 'active', parseEmployeeState)
  const [employeeCategory, setEmployeeCategory] = useUrlState<NonNullable<EmployeeTarget['category']> | ''>('employeeCategory', '', parseEmployeeCategory)
  const [employeeQuery, setEmployeeQuery] = useUrlState<string>('employeeQ', '')
  const employee = employeeId ? employeeTarget(employeeId, { tab: employeeTab, state: employeeState, category: employeeCategory || null }) : null
  const applyEmployee = useCallback((target: EmployeeTarget | null, query = '') => {
    setEmployeeId(target?.employeeId ?? '')
    setEmployeeTab(target?.tab ?? 'tasks')
    setEmployeeState(target?.state ?? 'active')
    setEmployeeCategory(target?.category ?? '')
    setEmployeeQuery(query)
    writeParams(employeeAddress(target, query))
  }, [setEmployeeId, setEmployeeTab, setEmployeeState, setEmployeeCategory, setEmployeeQuery])
  // One history owner covers employee pages and task cards in their opening order.
  const baseFrame = (): EmployeeFrame => ({ taskId: null, employee: null, query: '', scroll: window.scrollY })
  const frames = useRef<EmployeeFrame[]>(initialEmployeeFrames({ taskId: openTaskId, employee, query: employeeQuery, scroll: 0 }))
  const [navigationDepth, setNavigationDepth] = useState(frames.current.length)
  const [trail, setTrail] = useState<string[]>([])
  const taskPlaces = useRef(new Map<string, { scroll: number; focusTaskId?: string }>())
  const frame = useRef<EmployeeFrame>({ taskId: openTaskId, employee, query: employeeQuery, scroll: 0 })
  frame.current = { taskId: openTaskId, employee, query: employeeQuery, scroll: window.scrollY }
  const reviewSourceScroll = useRef<number | null>(null)
  const taskSourceSection = useRef<Section | null>(null)
  const restoreScroll = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => restoreScroll.current?.(), [])
  const syncFrames = useCallback(() => {
    setNavigationDepth(frames.current.length)
    setTrail(frames.current.flatMap(item => item.taskId ? [item.taskId] : []))
  }, [])
  const closeTaskSteps = useCallback((remaining: number) => {
    const target = frames.current[remaining] ?? baseFrame()
    frames.current = frames.current.slice(0, remaining)
    applyEmployee(target.employee, target.query)
    setOpenTaskId(target.taskId)
    syncFrames()
    restoreScroll.current?.()
    restoreScroll.current = holdScroll(target.scroll)
  }, [applyEmployee, setOpenTaskId, syncFrames])
  const pushFrame = useCallback(() => {
    frames.current.push({ ...frame.current, scroll: window.scrollY })
    syncFrames()
  }, [syncFrames])
  const openEmployeePage = useCallback((target: EmployeeTarget) => {
    if (frame.current.employee?.employeeId === target.employeeId && !frame.current.taskId) {
      applyEmployee(target, frame.current.query)
      return
    }
    pushFrame()
    setOpenTaskId(null)
    applyEmployee(target)
    restoreScroll.current?.()
    restoreScroll.current = holdScroll(0)
  }, [applyEmployee, pushFrame, setOpenTaskId])
  /** External links start a fresh chain; internal links preserve their source. */
  const openTask = useCallback((id: string | null, sourceScroll: number | null = null, focusDiscussion = false) => {
    reviewSourceScroll.current = sourceScroll
    taskSourceSection.current = sourceScroll === null ? null : section
    frames.current = id ? [{ ...baseFrame(), scroll: sourceScroll ?? window.scrollY }] : []
    applyEmployee(null)
    taskPlaces.current.clear()
    setOpenTaskId(id, focusDiscussion)
    syncFrames()
  }, [setOpenTaskId, applyEmployee, section, syncFrames])
  const stepToTask = useCallback((id: string) => {
    if (frame.current.taskId === id) return
    pushFrame()
    setOpenTaskId(id)
  }, [pushFrame, setOpenTaskId])
  const openReviewTask = useCallback((id: string) => {
    if (frame.current.employee || frame.current.taskId) stepToTask(id)
    else openTask(id, window.scrollY)
  }, [openTask, stepToTask])
  const openTaskDiscussion = useCallback((id: string) => openTask(id, window.scrollY, true), [openTask])
  const taskDiscussion = { unread: unread.tasks, open: openTaskDiscussion }
  useEffect(() => {
    if (!employee || openTaskId) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      event.preventDefault()
      closeTopLayer()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [employeeId, openTaskId])
  // The task opened by a link to its files (`&attach=1`): its files block is pointed at, for that task only.
  const [filesFor, setFilesFor] = useState<string | null>(() => (readParam('attach') === '1' ? openTaskId : null))
  useEffect(() => {
    if (filesFor && filesFor !== openTaskId) setFilesFor(null)
  }, [filesFor, openTaskId])
  // The work report opens from the same chat list, but is not a group/direct chat.
  const [chatParam, setChatParam] = useUrlState<string>('c', '', (raw) => (UUID.test(raw) || raw === DAILY_REPORTS_CHAT ? raw : null))
  const openChatId = section === 'chats' && chatParam ? chatParam : null
  // The «Новая задача» form: null = closed; `responsibleId` = opened for that person (appActions.newTask).
  const [creating, setCreating] = useState<{ responsibleId?: string } | null>(null)
  // The tasks board is drawn afresh (its filters read from the address again) when another screen opens it on a person.
  const [tasksEpoch, setTasksEpoch] = useState(0)
  // The phone menu is a layer too: Back closes it, and Back with nothing open (the edge swipe, the Android watchman) opens it.
  const [menuOpen, setMenuOpen] = useState(false)
  const [adminMobileHelpTarget, setAdminMobileHelpTarget] = useState<HTMLSpanElement | null>(null)
  const closeMenu = useCallback(() => setMenuOpen(false), [])
  useLayer(menuOpen, closeMenu)
  const openMenu = useCallback(() => setMenuOpen(true), [])
  const notices = useNotifications()
  const [feedOpen, setFeedOpen] = useState(false)
  // A link from a push whose task is still loading, or turned out to be gone.
  const [linkNotice, setLinkNotice] = useState<LinkNoticeKind | null>(null)
  const closeLinkNotice = useCallback(() => setLinkNotice(null), [])
  // The taps already followed: the mailbox and the message bring the same one.
  const seenTaps = useRef(createSeenIds())
  // The link of a push that opened a task the data does not have: how it was brought, for the note on how it went.
  const linked = useRef<{ taskId: string; via: LinkVia } | null>(null)
  // follow() reads the open task and the data through this, so it stays one function and its listeners are not re-added.
  const current = useRef({ openTaskId, lookup })
  useEffect(() => {
    current.current = { openTaskId, lookup }
  })

  const follow = useCallback(
    (link: AppLink, via: LinkVia = 'app') => {
      const now = current.current
      const note = (details: Record<string, string | number | boolean | null>) => {
        if (via !== 'app') reportLink('link', { via, taskId: link.taskId, ...details })
      }
      // Its task is on screen already: nothing to redo (the card keeps its steps, nothing blinks).
      if (link.taskId && link.taskId === now.openTaskId && now.lookup.tasks.has(link.taskId)) {
        note({ inData: true, action: 'already-open' })
        return
      }
      // A link from a push, the service worker or a window (e.g. «Написать» in an employee card) lands on a clean screen:
      // whatever was open is closed first, the new target is not opened under it.
      closeAllLayers()
      setLinkNotice(null)
      if (link.taskId) {
        const taskId = link.taskId
        setSection('tasks')
        openTask(taskId)
        setFilesFor(link.attach ? taskId : null)
        if (now.lookup.tasks.has(taskId)) {
          note({ inData: true, action: 'opened' })
        } else {
          // Not in the data: an old done task (the list holds the last 30 days), or made while the app was asleep, and so was the live
          // channel. The effect on the open task below loads it by its id and notes how that went.
          linked.current = { taskId, via }
        }
      } else if (link.chatId) {
        setSection('chats')
        setChatParam(link.chatId)
      } else if (link.chat) {
        setSection('chat')
      } else if (link.poll) {
        setSection('pulse')
      }
      if (link.feed) setFeedOpen(true)
    },
    [setSection, openTask, setChatParam],
  )

  // Opened from a push: `?task=` simply stays (it is the open task); `?chat=`, `?notifications=`, `?poll=` and `&attach=`
  // are one-shot and leave the address, the screen state around them stays.
  // With the app already open, the service worker posts the link instead of reloading the page. The message may never come
  // (the page was asleep or not listening yet), so the link also waits in the mailbox (pwa/pendingLink.ts): it is taken now
  // and whenever the app comes back to the screen, and dropped when the message brings it first.
  useEffect(() => {
    // Read before the one-shot parameters leave the address: the mailbox link is compared with the page's own.
    const start = parseLink(window.location.href)
    if (start.chat || start.chatId || start.feed || start.poll) {
      follow({ ...start, taskId: null })
      writeParams({ chat: null, notifications: null, poll: null })
    }
    if (start.attach) writeParams({ attach: null })
    const mailbox = 'caches' in window ? caches : null
    const takeMailbox = async (opening: AppLink | null) => {
      const pending = mailbox ? await takePendingLink(mailbox).catch(() => null) : null
      if (!pending || !seenTaps.current.claim(pending.id)) return
      const link = parseLink(pending.url)
      // The push opened the app on this very link: it is on screen already.
      if (opening && sameLink(link, opening)) {
        reportLink('link', { via: 'start', taskId: link.taskId, inData: link.taskId ? current.current.lookup.tasks.has(link.taskId) : null })
        return
      }
      follow(link, 'mailbox')
    }
    void takeMailbox(start)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void takeMailbox(null)
    }
    document.addEventListener('visibilitychange', onVisible)
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown; id?: unknown } | null
      if (data?.type !== 'open' || typeof data.url !== 'string') return
      if (typeof data.id === 'string') {
        if (!seenTaps.current.claim(data.id)) return
        if (mailbox) void dropPendingLink(mailbox, data.id).catch(() => {})
      }
      follow(parseLink(data.url), 'message')
    }
    navigator.serviceWorker?.addEventListener('message', onMessage)
    const offAppLink = onAppLink((href) => follow(parseLink(href)))
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      navigator.serviceWorker?.removeEventListener('message', onMessage)
      offAppLink()
    }
  }, [follow])

  // Looking at a task, the general chat or a group/direct chat reads its notifications: on opening, once the count has loaded,
  // and for each new one that comes while it stays open (the count goes up). Not while the app is hidden.
  const unreadNotices = notices.unread
  const readNotices = notices.read
  const chatOpen = section === 'chat'
  useEffect(() => {
    const read = () => {
      if (unreadNotices === 0 || document.visibilityState !== 'visible') return
      if (openTaskId) void readNotices({ taskId: openTaskId })
      if (chatOpen) void readNotices({ general: true })
      if (openChatId && openChatId !== DAILY_REPORTS_CHAT) void readNotices({ chatId: openChatId })
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [openTaskId, chatOpen, openChatId, unreadNotices, readNotices])

  // Real mode: the server already filtered the tasks for the viewer.
  const sees = (task: Task) => !DEMO || canViewerSee(viewer, task, lookup)
  // Subtasks live inside their parent's panel, not on the board.
  const visible = workspace.tasks.filter((task) => task.parentId === null && sees(task)).map((task) => resolveTask(task, lookup))
  const taskListVisible = visible.filter(row => matchesTaskListScope(viewer, row.task, lookup))
  // A self-assigned subtask must not disappear just because its parent belongs to another scope.
  const myVisible = workspace.tasks.filter(task => sees(task) && task.authorId === viewer.id && task.responsibleId === viewer.id).map(task => resolveTask(task, lookup))
  const myTaskCount = activeTaskCounts(myVisible, []).taskCount
  const reviewQueue = personalReviewQueue(workspace.tasks, viewer, lookup, DEMO)
  const chatsUnread = Object.values(unread.chats).reduce((total, n) => total + n, 0)
  const { taskCount, unitCounts } = activeTaskCounts(taskListVisible, workspace.units)
  const openTaskRecord = openTaskId ? lookup.tasks.get(openTaskId) : undefined
  const openView = openTaskRecord && sees(openTaskRecord) ? resolveTask(openTaskRecord, lookup) : undefined
  useLayers(navigationDepth, closeTaskSteps)
  // After the registry itself went back in history, the landed entry has an older address: write the screen's state again.
  const screen = useRef({ section, reviewQuery, peopleTab, overviewView, settingsTab, viewParam, unitParam, respParam, taskParam, chatParam, helpTopic, employeeId, employeeTab, employeeState, employeeCategory, employeeQuery, employeeDivisionId: divisionFilters.employeeDivisionId, taskDivisionId: divisionFilters.taskDivisionId, taskDivisionScope: divisionFilters.taskDivisionScope, includeCompany: divisionFilters.includeCompany })
  useLayoutEffect(() => {
    screen.current = { section, reviewQuery, peopleTab, overviewView, settingsTab, viewParam, unitParam, respParam, taskParam, chatParam, helpTopic, employeeId, employeeTab, employeeState, employeeCategory, employeeQuery, employeeDivisionId: divisionFilters.employeeDivisionId, taskDivisionId: divisionFilters.taskDivisionId, taskDivisionScope: divisionFilters.taskDivisionScope, includeCompany: divisionFilters.includeCompany }
  })
  // The board's filters that openTasksFor has just cleared in the address. Going back replaces the whole address with the older
  // entry's, filters included, so the next rewrite (the pop follows within a moment) puts them back as cleared.
  const clearedFilters = useRef<Record<string, string | null> | null>(null)
  const rewriteAddress = useCallback(() => {
    const now = screen.current
    writeDivisionFilters({
      ...navigationFields.current,
      s: now.section === 'tasks' ? null : now.section,
      overviewView: now.overviewView === 'tree' ? null : now.overviewView,
      settingsTab: now.settingsTab === 'profile' ? null : now.settingsTab,
      reviewQ: now.reviewQuery,
      tab: now.section === 'people' && now.peopleTab !== 'list' ? now.peopleTab : null,
      view: now.viewParam,
      unit: now.unitParam,
      resp: now.respParam,
      task: now.taskParam,
      ...employeeAddress(now.employeeId ? employeeTarget(now.employeeId, { tab: now.employeeTab, state: now.employeeState, category: now.employeeCategory || null }) : null, now.employeeQuery),
      c: now.chatParam,
      topic: now.section === 'help' && now.helpTopic !== 'tasks' ? now.helpTopic : null,
      employeeDivisionId: now.employeeDivisionId,
      taskDivisionId: now.taskDivisionId,
      taskDivisionScope: now.taskDivisionScope,
      includeCompany: now.includeCompany ? 'true' : null,
      ...clearedFilters.current,
    })
  }, [])
  useBackNavigation(openMenu, rewriteAddress)
  // The made-up task of the overview's chapter «Учебная задача» (help/sample): it lives only while the tour runs.
  const [sampleOpen, setSampleOpen] = useState(false)
  /** «Далее» of a tour step with an action (help/engine/types.ts): done here, in the same tap. */
  const onTourAction = useCallback((action: TourAction) => {
    if (action === 'open-sample-task') setSampleOpen(true)
    else if (action === 'close-sample-task') setSampleOpen(false)
    // Unsent: the draft, if begun, stays (TaskForm keeps it).
    else if (action === 'close-task-form') setCreating(null)
    else setMenuOpen(false)
  }, [])
  // A tour that ends for any reason takes the made-up task with it; the screen writes its own address again (TourProviderProps.onEnd).
  const onTourEnd = useCallback(() => {
    setSampleOpen(false)
    rewriteAddress()
  }, [rewriteAddress])
  // Holders of right 1 and anyone with active reports invite.
  const canInvite =
    !DEMO && (hasRight(workspace.me, 'invite') || lookup.org.reportsOf(workspace.me.id).some((id) => lookup.org.isActive(id)))
  // The pulse table is for those who see someone besides themselves: reports, holders of right 7 (admins and the owner too).
  const showPulse = hasRight(viewer, 'see_pulse') || lookup.org.reportsOf(viewer.id).some((id) => lookup.org.isActive(id))

  // A form opened for a chosen person starts with them as the responsible and keeps its own draft: the plain form's older draft
  // would replace the choice (a draft is restored whole, drafts.ts). Only an active colleague can be that choice.
  const newTaskFor = creating?.responsibleId && creating.responsibleId !== viewer.id && lookup.org.isActive(creating.responsibleId) ? creating.responsibleId : undefined
  const newTaskKey = newTaskDraftKey(workspace.me.id, newTaskFor)

  // What other screens may ask of the app (appActions.tsx).
  const newTask = useCallback((options?: { responsibleId?: string }) => {
    if (DEMO) window.alert('В тестовой версии задачи не создаются — это доступно в рабочей версии.')
    else setCreating({ responsibleId: options?.responsibleId })
  }, [])
  /**
   * «Задачи» afresh on one person («Открыть задачи →») or one department (the menu, decision 02.11). Whatever is open on top (a
   * card, a level of «Отделы», the phone menu) closes first. The board then drops what it remembered (search, status, period, «Мои
   * задачи», the other person or department) that would hide some of those tasks: `mine=all` is the explicit «everyone's» that also
   * beats a stored «Мои задачи» default. Drawn afresh, it reads the address again.
   */
  const openBoard = useCallback(
    (target: { responsibleId: string | null; unitId: string | null }) => {
      const fresh = { mine: 'all', quick: null, q: null, author: null, status: null, prio: null, due: null, from: null, to: null, done: null, taskCategory: null, duePeriod: null, dueFrom: null, dueTo: null, employeeDivisionId: null, taskDivisionId: null, taskDivisionScope: null, includeCompany: null }
      if (target.responsibleId && (readParam('employeeDivisionId') || readParam('taskDivisionId') || readParam('taskDivisionScope'))) setStructureNotice('Открыты задачи сотрудника. Фильтры подразделений сброшены, чтобы показать все доступные задачи этого человека.')
      closeAllLayers()
      writeDivisionFilters(fresh)
      // The layers just closed go back in history, which brings back an older address: rewriteAddress writes this again.
      clearedFilters.current = fresh
      window.setTimeout(() => {
        if (clearedFilters.current === fresh) clearedFilters.current = null
      }, ADDRESS_SETTLE_MS)
      setUnitId(target.unitId)
      setRespParam(target.responsibleId && current.current.lookup.users.has(target.responsibleId) ? target.responsibleId : '')
      setSection('tasks')
      setTasksEpoch((epoch) => epoch + 1)
    },
    [setUnitId, setRespParam, setSection],
  )
  const openTasksFor = useCallback(
    (userId: string) => {
      openBoard({ responsibleId: userId, unitId: null })
      // «Отделы» has no tasks to narrow: «Канбан», not remembered as the chosen view.
      setViewParam('board')
    },
    [openBoard, setViewParam],
  )
  // A task by id from what the screen knows, or loaded with its family; null — «Задача недоступна» (extraTasks.ts).
  const ensure = useCallback(
    (taskId: string) => ensureTask(taskId, (id) => current.current.lookup.tasks.get(id), api.tasksByIds, keepTasks),
    [keepTasks],
  )

  // A task the address, a link or the feed names but the data has not got is loaded by its id with its family (extraTasks.ts, kept
  // apart from the list). One the server does not give — deleted, or not this person's — is «Задача недоступна», and the card closes.
  useEffect(() => {
    if (!openTaskId || current.current.lookup.tasks.has(openTaskId)) return
    let stale = false
    // A link of a push that brought us here: how it went is noted for the server log (pwa/diagnostics.ts).
    const via = linked.current?.taskId === openTaskId ? linked.current.via : null
    linked.current = null
    setLinkNotice('opening')
    void openResult(openTaskId, ensure).then((result) => {
      // The person has moved on meanwhile (another task, the card closed): their screen stays as it is.
      if (stale) return
      if (result === 'found') {
        setLinkNotice(null)
      } else {
        if (result === 'missing') purgeTaskDrafts([openTaskId], undefined, viewer.id)
        closeTaskSteps(Math.max(0, frames.current.length - 1))
        setLinkNotice(result)
      }
      if (via && via !== 'app') reportLink('link', { via, taskId: openTaskId, inData: false, loaded: result !== 'failed', found: result === 'found' })
    })
    return () => {
      stale = true
      setLinkNotice((notice) => (notice === 'opening' ? null : notice))
    }
  }, [openTaskId, ensure, closeTaskSteps, lookup.tasks])
  const appActions = useMemo<AppActions>(
    () => ({ openTask, newTask, openTasksFor, reload, viewer, ensureTask: ensure, keepTasks }),
    [openTask, newTask, openTasksFor, reload, viewer, ensure, keepTasks],
  )

  async function logout(everywhere: boolean) {
    if (everywhere && !window.confirm('Завершить сеансы на всех устройствах, включая этот?')) return
    const confirmed = await beginLocalLogout(
      (signal) => (everywhere ? serverApi.logoutAll(signal) : serverApi.logout(signal)).catch((error: unknown) => {
        if (!isUnauthorized(error) || error instanceof UnconfirmedSessionError) throw error
      }),
      () => {
        // Explicit logout forgets drafts/place; received revocation still preserves the same user's own drafts.
        clearDrafts()
        forgetPlace()
        endSession(false)
        onSignedOut()
      },
    )
    if (!confirmed) {
      const unconfirmed = everywhere ? 'Завершение сеансов на других устройствах не подтверждено.' : 'Завершение сеанса на сервере не подтверждено.'
      window.alert(`Вы вышли на этом устройстве. ${unconfirmed}`)
    }
  }

  /** A section from the menu (and from a «Помощь» tour whose menu item is out of reach). */
  const showSection = (next: Section) => {
    if (openTaskId || employee) closeTaskSteps(0)
    // «?» and «Помощь» open on the questions of the section on screen.
    if (next === 'help' && section !== 'help') setHelpTopic(isHelpTopic(section) ? section : 'tasks')
    setSection(next)
    if ((next === 'tasks' || next === 'my') && view === 'places') setViewParam('list')
    // A tap on «Чаты» goes to the list, not back into the last chat.
    setChatParam('')
    // Coming back to the board after a while: catch up in case a live event was missed.
    if ((next === 'my' || next === 'tasks' || next === 'review') && !DEMO) void reload()
  }

  return (
    // The general chat fills the screen and scrolls inside its list; other pages scroll the document.
    // EmployeeCardHost: any name in the app can open that person's card (people/PersonLink).
    // AppActionsProvider: any screen, the card included, can open a task, start one for someone or show someone's tasks.
    // TourProvider: «Показать» of «Помощь» and the first-entry overview, over the screen (the employee card stands apart).
    <AppActionsProvider actions={appActions}>
    <EmployeeCardHost lookup={lookup} onChanged={reload} onOpenEmployee={openEmployeePage}>
    <TourProvider
      section={section}
      openTaskId={openView?.task.id ?? null}
      tasksView={view}
      placesVisible={placesVisible}
      viewer={viewer}
      lookup={lookup}
      showPulse={showPulse}
      showAdmin={showAdmin}
      onNavigate={showSection}
      onAction={onTourAction}
      onEnd={onTourEnd}
    >
    <div className={`app${!employee && (section === 'chat' || openChatId) ? ' is-fill' : ''}`}>
      <Sidebar
        section={section}
        employee={employee ? employee.employeeId === viewer.id ? 'self' : 'other' : undefined}
        adminHelpRef={setAdminMobileHelpTarget}
        onSection={showSection}
        units={unitCounts}
        // «Отделы» are not narrowed by the department: none is marked there, and a tap on any opens «Канбан» with it (a tap on the
        // marked one would only drop it). The department stays in the address for «Канбан» and «Список».
        activeUnitId={view === 'places' ? null : unitId}
        onSelectUnit={(id) => {
          if (openTaskId) openTask(null)
          // A tap on the marked department (or on «Задачи») only drops it.
          if (!id) return setUnitId(null)
          // A department opens its tasks afresh, as «Открыть задачи →» does a person's (decision 02.11): before, a person left by it
          // narrowed the department to nothing. On «Отделы», which a department does not narrow, it is «Канбан», not remembered.
          openBoard({ responsibleId: null, unitId: id })
          if (view === 'places') setViewParam('board')
        }}
        taskCount={taskCount}
        myTaskCount={myTaskCount}
        reviewCount={reviewQueue.length}
        chatUnread={unread.general}
        chatsUnread={chatsUnread}
        me={DEMO ? null : workspace.me}
        onLogout={() => void logout(false)}
        onLogoutAll={() => void logout(true)}
        bell={<NotificationBell unread={notices.unread} onOpen={() => setFeedOpen(true)} />}
        menuOpen={menuOpen}
        onMenuOpen={setMenuOpen}
        showPulse={showPulse}
        showAdmin={showAdmin}
      />

      <main className="main">
        <OfflineBanner />
        {structureNotice && <p className="draft-note" role="status">{structureNotice} <button className="link-button" onClick={() => setStructureNotice('')}>Скрыть</button></p>}
        {linkNotice && <LinkNotice kind={linkNotice} onClose={closeLinkNotice} />}
        {refreshError != null && (
          <div className="error-note" role="alert">
            <p>Не удалось обновить данные. {errorMessage(refreshError)}</p>
            <CheckPageButton error={refreshError} />
          </div>
        )}
        {employee && (lookup.users.has(employee.employeeId) ? <EmployeePageView
          key={employee.employeeId} user={lookup.users.get(employee.employeeId)!} tasks={workspace.tasks}
          lookup={lookup} viewer={viewer} dataSource={workspace} target={employee}
          query={employeeQuery} onQueryChange={setEmployeeQuery}
          onSelectionChange={target => applyEmployee(target, employeeQuery)}
          onOpenEmployee={openEmployeePage} onOpenTask={openReviewTask} onCreateTask={newTask}
          backLabel={SECTION_TITLES[menuSection(section)]}
          onBack={() => { if (!closeTopLayer()) closeTaskSteps(Math.max(0, navigationDepth - 1)) }}
          onChanged={reload} keepTasks={keepTasks}
        /> : <p className="list-empty">Сотрудник недоступен.</p>)}
        <div hidden={Boolean(employee)} style={employee ? undefined : { display: 'contents' }}>
        {section === 'review' ? (
          <ReviewPage queue={reviewQueue} viewer={viewer} lookup={lookup} query={reviewQuery} onQuery={setReviewQuery} onOpen={openReviewTask} onTasks={() => showSection('tasks')} discussion={taskDiscussion} />
        ) : section === 'overview' || section === 'team' ? (
          <>
            <nav className="overview-navigation" aria-label="Вид обзора">
              {(['tree', 'people', ...(placesVisible ? ['places'] : [])] as OverviewView[]).map(id => <button key={id} type="button"
                data-help={id === 'tree' ? 'nav.people-structure' : id === 'people' ? 'nav.people-list' : undefined}
                className={`chip${overviewView === id ? ' is-active' : ''}`} aria-pressed={overviewView === id} onClick={() => setOverviewView(id)}>{id === 'tree' ? 'Дерево подчинения' : id === 'people' ? 'Поиск коллег' : 'Отделы и офисы'}</button>)}
            </nav>
            {overviewView === 'tree' && contentSlots?.overviewTree ? <NavigationChildHost
              context={{ viewer, lookup, workspace, onOpenTask: openReviewTask, onCreateTask: input => newTask(input), onBack: () => showSection('tasks') }}
              render={context => contentSlots.overviewTree!({ ...context, viewState: overviewTreeState, onViewStateChange: setOverviewTreeState })}
            /> : overviewView === 'places' && placesVisible ? <TasksPage
              workspace={workspace} lookup={lookup} visible={visible} viewer={viewer} onViewerChange={setViewerId}
              view="places" onView={chooseView} placesVisible={placesVisible} unitId={unitId} onUnitChange={setUnitId}
              responsibleId={respParam} onResponsibleChange={setRespParam} onOpen={openReviewTask}
              onCreate={() => setCreating({})} reviewCount={reviewQueue.length} onReview={() => showSection('review')}
            /> : <PeoplePage workspace={workspace} lookup={lookup} canInvite={canInvite} onChanged={reload}
              showViewTabs={false} tab={overviewView === 'people' ? 'list' : 'structure'} onTab={tab => setOverviewView(tab === 'list' ? 'people' : 'tree')} />}
          </>
        ) : section === 'people' ? (
          <PeoplePage workspace={workspace} lookup={lookup} canInvite={canInvite} onChanged={reload} tab={peopleTab} onTab={setPeopleTab} />
        ) : section === 'roadmap' ? (
            <RoadmapPage workspace={workspace} lookup={lookup} viewer={viewer} onOpenTask={openReviewTask} onNavigationStateChange={rememberNavigationFields} loadTasks={contentSlots?.loadRoadmapTasks} />
        ) : section === 'admin' ? (
          <AdminPage workspace={workspace} lookup={lookup} viewer={viewer} onChanged={reload} mobileHelpTarget={adminMobileHelpTarget} />
        ) : section === 'chat' ? (
          <GeneralChatPage key={workspace.tree?.rootId ?? 'company'} users={workspace.users} me={viewer} />
        ) : section === 'chats' ? (
          <ChatsPage users={workspace.users} units={lookup.units} me={viewer} chatId={openChatId} onOpen={(id) => setChatParam(id ?? '')} unread={unread.chats} />
        ) : (section === 'pulse' || section === 'rating') && contentSlots?.combinedPulse ? (
          <NavigationChildHost
            context={{ viewer, lookup, workspace, onOpenTask: openReviewTask, onCreateTask: input => newTask(input), onBack: () => showSection('tasks') }}
            render={context => contentSlots.combinedPulse!({ ...context, period: analyticsPeriod, onPeriodChange: chooseAnalyticsPeriod,
              periodControl: <PeriodControl value={analyticsPeriod} onChange={chooseAnalyticsPeriod} label="Период" today={lookup.today} />,
              initialTab: section === 'rating' ? 'rating' : 'pulse',
            })}
          />
        ) : section === 'rating' ? (
          <RatingPage users={workspace.users} me={viewer} lookup={lookup} />
        ) : section === 'pulse' ? (
          showPulse ? <PulsePage users={workspace.users} me={viewer} lookup={lookup} /> : <RatingPage users={workspace.users} me={viewer} lookup={lookup} />
        ) : section === 'help' ? (
          <HelpPage topic={helpTopic} onTopic={setHelpTopic} me={viewer} lookup={lookup} />
        ) : section === 'settings' && contentSlots?.ownSettings && contentSlots.renderOwnProfile ? (
          contentSlots.ownSettings({ viewer, lookup, tab: settingsTab, onTabChange: setSettingsTab,
            onChanged: async (_updated?: UserDto) => { await reload() },
            renderOwnProfile: contentSlots.renderOwnProfile,
            onSignOut: logout,
            onRequireSignIn: reason => { onSignedOut(reason); endSession(false) },
            revision: sessionRevision(),
          })
        ) : section === 'settings' ? (
          <>
            <header className="page-head">
              <div className="page-head-title">
                <h1>Настройки</h1>
              </div>
            </header>
            <InstallCard />
            <PushSettings />
            <NotificationPrefs isOwner={viewer.role === 'owner'} />
          </>
        ) : (
          <TasksPage
            key={`${section}-${tasksEpoch}`}
            workspace={workspace}
            lookup={lookup}
            visible={section === 'my' ? myVisible : taskListVisible}
            taskScope={section === 'my' ? 'my' : 'tasks'}
            onNavigationStateChange={rememberNavigationFields}
            viewer={viewer}
            onViewerChange={setViewerId}
            view={section === 'my' && view === 'places' ? 'list' : view}
            onView={chooseView}
            placesVisible={placesVisible}
            unitId={unitId}
            onUnitChange={setUnitId}
            responsibleId={respParam}
            onResponsibleChange={setRespParam}
            onOpen={openReviewTask}
            discussion={taskDiscussion}
            onCreate={() => setCreating({})}
            reviewCount={reviewQueue.length}
            onReview={() => showSection('review')}
          />
        )}
        </div>
      </main>

      {openView && (
        <TaskPanel
          key={openView.task.id}
          view={openView}
          viewer={viewer}
          lookup={lookup}
          onClose={() => closeTaskSteps(Math.max(0, navigationDepth - 1))}
          onBack={() => { if (!closeTopLayer()) closeTaskSteps(0) }}
          backLabel={employee ? 'К сотруднику' : trail.length > 0 ? 'К предыдущей задаче' : section === 'review' ? 'К проверке' : section === 'roadmap' ? 'К роадмапу' : section === 'overview' || section === 'people' ? 'К обзору' : section === 'my' ? 'К моим задачам' : respParam ? `К ${fullName(findUser(lookup, respParam))}` : 'К списку задач'}
          preferSourceBack={Boolean(employee) || (section === 'review' || taskSourceSection.current === section) && trail.length === 0}
          onOpenTask={stepToTask}
          onOpenParent={id => { if (frames.current.at(-1)?.taskId === id) { if (!closeTopLayer()) closeTaskSteps(Math.max(0, navigationDepth - 1)) } else stepToTask(id) }}
          navigationPlaces={taskPlaces.current}
          onChanged={reload}
          focusFiles={filesFor === openView.task.id}
          focusDiscussion={discussionTaskId === openView.task.id}
        />
      )}

      {creating && (
        <Sheet title="Новая задача" onClose={() => setCreating(null)}>
          <TaskForm
            key={newTaskKey}
            initial={newTaskValues(newTaskFor ?? viewer.id)}
            draftKey={newTaskKey}
            lookup={lookup}
            canAssign={(user) => canAssign(viewer, user.id, lookup.org)}
            allowHot
            viewer={viewer}
            submitLabel="Создать задачу"
            onSubmit={async (values) => {
              const task = await serverApi.createTask(toCreateInput(values))
              // «Попросить»: the task exists as «Высокий»; the request shows on its card (a failed one can be repeated from there).
              if (values.askHot) await askHotFor(task.id, values.askHot)
              await reload()
              setCreating(null)
              openTask(task.id)
            }}
            onCancel={() => setCreating(null)}
            onOpenTask={(id) => {
              setCreating(null)
              openTask(id)
            }}
          />
        </Sheet>
      )}

      {sampleOpen && <SampleTask me={viewer} onClose={() => setSampleOpen(false)} />}

      {feedOpen && (
        <NotificationFeed
          unread={notices.unread}
          lookup={lookup}
          onChanged={reload}
          version={notices.version}
          onRead={notices.read}
          onOpenTask={(taskId) => {
            setSection('tasks')
            openTask(taskId)
          }}
          onOpenChat={(chatId) => {
            if (chatId) {
              setSection('chats')
              setChatParam(chatId)
            } else {
              setSection('chat')
            }
          }}
          onSettings={() => {
            setSettingsTab('notifications')
            showSection('settings')
          }}
          onClose={() => setFeedOpen(false)}
        />
      )}

      <OnboardingOffer
        meId={workspace.me.id}
        busy={!!openTaskId || !!creating || feedOpen || linkNotice !== null}
        onNavigate={showSection}
      />
    </div>
    </TourProvider>
    </EmployeeCardHost>
    </AppActionsProvider>
  )
}
