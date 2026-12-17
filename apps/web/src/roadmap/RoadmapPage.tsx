import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { allowedActions, responsibleIdsOf, TASK_STATUS_LABELS, type TaskStatus, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { DEMO, serverApi } from '../api'
import { useAppActions } from '../appActions'
import { ErrorNote } from '../components/ui'
import { TaskCardDialog } from '../components/TaskCardDialog'
import { PHONE_QUERY, useMedia } from '../useMedia'
import { buildLookup, canViewerSee, fullName, visibilityContext, type Lookup } from '../workspace'
import type { DueChange } from './drag'
import { GROUPINGS, GROUPING_LABELS, SCALES, SCALE_LABELS, buildRoadmap, type RoadmapGrouping, type RoadmapScale } from './layout'
import { RoadmapBoard } from './RoadmapBoard'
import { useStoredChoice } from './settings'
import './roadmap.css'
import { TaskDivisionSelect } from '../structure/TaskDivisionSelect'
import { taskDivisionSelection } from '../structure/taskDivisionFilter'
import { useDivisionFilters } from '../structure/useDivisionFilters'
import { taskMatchesDivision } from '@task-manager/shared/model'
import { useUrlState, writeParams } from '../urlState'
import { PeriodControl } from '../components/period/PeriodControl'
import { isIsoDate, parsePeriodPreset, periodBounds, presetPeriod, type PeriodPreset, type PeriodValue } from '../components/period/period'
import type { LoadRoadmapTasks } from '../nav/contentSlots'
import type { Task } from '@task-manager/shared/model'
import { useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { useLive } from '../chat/useLive'
import { listChangeOf } from '../liveTasks'

export interface RoadmapPageProps {
  workspace: WorkspaceDto
  lookup: Lookup
  /** Who is looking: the signed-in user, in the demo the person chosen in «Смотреть как». */
  viewer: UserDto
  onOpenTask?: (taskId: string) => void
  onNavigationStateChange?: (values: Record<string, string | null>) => void
  /** B supplies a complete, currently authorized historical source on the reviewed common base. */
  loadTasks?: LoadRoadmapTasks
}

/** A phone, or a touch screen of any size: it scrolls the timeline and has no edge to drag. */
type RoadmapStatus = '' | TaskStatus | 'cancelled'
const ROADMAP_STATUSES: RoadmapStatus[] = ['', 'new', 'in_progress', 'review', 'done', 'cancelled']

interface RoadmapSettings {
  scale: RoadmapScale
  grouping: RoadmapGrouping
  division: string | null
  status: RoadmapStatus
  showDone: boolean
  narrowLabels: boolean
  period: PeriodValue
}

const COMPACT_QUERY = `${PHONE_QUERY}, (pointer: coarse)`

/** «Роадмап»: the tasks the viewer sees as bars from the day they were set to their due day. */
export function RoadmapPage({ workspace, lookup, viewer, onOpenTask, onNavigationStateChange, loadTasks }: RoadmapPageProps) {
  const { openTask, reload } = useAppActions()
  const compact = useMedia(COMPACT_QUERY)
  // Scale and grouping stay on this device, like «Мои задачи» of the board; the completed tasks are hidden at every visit.
  const [scale, setScale] = useStoredChoice('roadmap.scale', SCALES, 'weeks')
  const [grouping, setGrouping] = useStoredChoice('roadmap.grouping', GROUPINGS, 'responsible')
  const [showDone, setShowDone] = useState(false)
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<RoadmapStatus>('')
  const [narrowLabels, setNarrowLabels] = useState(false)
  const [settings, setSettings] = useState<RoadmapSettings | null>(null)
  const [periodPreset, setPeriodPreset] = useUrlState<PeriodPreset>('roadmapPeriod', 'month', parsePeriodPreset)
  const [periodFrom, setPeriodFrom] = useUrlState<string>('roadmapFrom', '')
  const [periodTo, setPeriodTo] = useUrlState<string>('roadmapTo', '')
  const period: PeriodValue = { preset: periodPreset, from: periodFrom, to: periodTo }
  const content = useContentGeneration(), session = sessionRevision()
  const [liveRevision, setLiveRevision] = useState(0)
  const [historical, setHistorical] = useState<{ key: string; workspace: WorkspaceDto; tasks: readonly Task[]; context?: readonly Task[] } | null>(null)
  const invalidateHistory = useCallback(() => { setHistorical(null); setLiveRevision(value => value + 1) }, [])
  useLive(event => { if (listChangeOf(event)) invalidateHistory() }, { onReconnect: invalidateHistory })
  const historyKey = JSON.stringify([viewer, content, session, liveRevision, periodPreset, periodFrom, periodTo, showDone, periodPreset === 'all' || periodPreset === 'custom' ? '' : lookup.today])
  const boundary = useMemo(() => ({ historyKey, workspace, loadTasks }), [historyKey, workspace, loadTasks])
  const latestBoundary = useRef(boundary)
  latestBoundary.current = boundary
  const [loading, setLoading] = useState(false)
  // Task id -> the due day it is being saved with.
  const [saving, setSaving] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [error, setError] = useState<unknown>(null)
  const divisions = useDivisionFilters(lookup, true)
  const openSettings = () => setSettings({ scale, grouping, division: taskDivisionSelection(divisions), status, showDone, narrowLabels, period })
  const editSettings = (patch: Partial<RoadmapSettings>) => setSettings(current => current ? { ...current, ...patch } : null)
  const choosePeriod = (value: PeriodValue) => {
    setPeriodPreset(value.preset)
    setPeriodFrom(value.from)
    setPeriodTo(value.to)
    // Explicit defaults survive F5 even when the reusable hook omits its fallback.
    writeParams({ roadmapPeriod: value.preset, roadmapFrom: value.from, roadmapTo: value.to })
  }
  useEffect(() => {
    onNavigationStateChange?.({ roadmapPeriod: periodPreset, roadmapFrom: periodFrom, roadmapTo: periodTo })
  }, [periodPreset, periodFrom, periodTo, onNavigationStateChange])
  useEffect(() => {
    setHistorical(null)
    if (!loadTasks) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void loadTasks({ period: { preset: periodPreset, from: periodFrom, to: periodTo }, showDone }, controller.signal).then(result => {
      if (controller.signal.aborted || latestBoundary.current !== boundary) return
      if (result.complete !== true) throw new Error('Не удалось загрузить задачи за выбранный период.')
      setHistorical({ key: historyKey, workspace, tasks: result.tasks, context: result.context })
    }).catch(failure => { if (!controller.signal.aborted && latestBoundary.current === boundary) setError(failure) }).finally(() => {
      if (!controller.signal.aborted && latestBoundary.current === boundary) setLoading(false)
    })
    return () => controller.abort()
  }, [loadTasks, workspace, viewer.id, periodPreset, periodFrom, periodTo, showDone, historyKey, boundary])

  // Real mode: the server already filtered the tasks for the viewer; the demo has them all.
  const source = loadTasks ? historical?.key === historyKey && historical.workspace === workspace ? historical.tasks : [] : workspace.tasks
  const historicalLookup = useMemo(() => loadTasks && historical?.key === historyKey && historical.workspace === workspace
    ? buildLookup(workspace, lookup.now, new Map([...lookup.tasks, ...(historical.context ?? historical.tasks).map(task => [task.id, task] as const)])) : lookup,
  [loadTasks, historical, historyKey, workspace, lookup])
  const query = search.trim().toLocaleLowerCase('ru')
  const visible = useMemo(() => source.filter(task => {
    if (DEMO && !canViewerSee(viewer, task, historicalLookup)) return false
    if (!taskMatchesDivision(task, divisions.taskDivisionId, false, divisions.taskDivisionScope)) return false
    if (status && (task.cancelled ? 'cancelled' : task.status) !== status) return false
    if (!query || task.title.toLocaleLowerCase('ru').includes(query)) return true
    return responsibleIdsOf(task).some(id => {
      const person = historicalLookup.users.get(id)
      return person && fullName(person).toLocaleLowerCase('ru').includes(query)
    })
  }), [source, viewer, historicalLookup, divisions.taskDivisionId, divisions.taskDivisionScope, status, query])
  const bounds = periodBounds(period, lookup.today)
  const timelineWindow = loadTasks ? periodPreset === 'all' ? 'all' as const : isIsoDate(bounds.from) && isIsoDate(bounds.to) && bounds.from <= bounds.to ? bounds : undefined : undefined
  const roadmap = useMemo(
    () => buildRoadmap({ tasks: visible, users: lookup.users, units: lookup.units, now: lookup.now, today: lookup.today, scale, grouping, showDone, window: timelineWindow }),
    [visible, lookup, scale, grouping, showDone, bounds.from, bounds.to, periodPreset, loadTasks],
  )

  // Whose edge can be dragged: those who change the due day in the card (author, owner, right 11); never on a phone or in the demo.
  const draggable = useMemo(() => {
    const ids = new Set<string>()
    if (DEMO || compact) return ids
    for (const group of roadmap.groups) {
      for (const { task } of group.rows) {
        // The whole visibility context, as the card has it: a subtask may be visible through its parent only.
        if (allowedActions(viewer, task, visibilityContext(task, historicalLookup)).changeDue) ids.add(task.id)
      }
    }
    return ids
  }, [roadmap, viewer, historicalLookup, compact])

  // The due time stays as it was (null: the whole day); a refusal puts the bar back and says why.
  const saveDue = useCallback(
    async ({ taskId, dueDate }: DueChange) => {
      const task = lookup.tasks.get(taskId) ?? visible.find(task => task.id === taskId)
      if (!task) return
      setError(null)
      setSaving((current) => new Map(current).set(taskId, dueDate))
      try {
        await serverApi.updateTask(taskId, { dueDate, dueTime: task.dueTime })
        await reload()
      } catch (failure) {
        setError(failure)
      } finally {
        setSaving((current) => {
          const next = new Map(current)
          next.delete(taskId)
          return next
        })
      }
    },
    [lookup, visible, reload],
  )

  return (
    <div className={narrowLabels ? 'roadmap is-narrow-labels' : 'roadmap'}>
      <header className="page-head">
        <div className="page-head-title">
          <span className="mono-label with-checker">Сроки задач</span>
          <h1>
            <span className="marker">Роадмап</span>
          </h1>
        </div>
      </header>

      {divisions.notice && <p className="muted" role="status">{divisions.notice}</p>}
      <div className="roadmap-toolbar" data-help="roadmap.toolbar">
        <label className="search">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
          <input type="search" placeholder="Поиск задач" aria-label="Поиск задач и ответственных в роадмапе" value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        <button type="button" className="chip roadmap-settings-trigger" aria-haspopup="dialog" aria-label="Отображение и фильтры" onClick={openSettings}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="M4 7h7m4 0h5M4 12h2m4 0h10M4 17h10m4 0h2M11 4v6m-5-1v6m8-1v6"/></svg>
          <span>Отображение и фильтры</span>
        </button>
        <div className="roadmap-current-settings">
          <button type="button" className="chip" aria-haspopup="dialog" onClick={openSettings}>{SCALE_LABELS[scale]}</button>
          <button type="button" className="chip" aria-haspopup="dialog" onClick={openSettings}>{GROUPING_LABELS[grouping]}</button>
        </div>
      </div>
      {settings && <TaskCardDialog title="Настроить роадмап" onClose={() => setSettings(null)}>
        <div className="roadmap-settings-form">
          <fieldset>
            <legend className="field-label">Масштаб</legend>
            <div className="segmented" role="group" aria-label="Масштаб">
              {SCALES.map(id => <button key={id} type="button" className={id === settings.scale ? 'is-active' : undefined} aria-pressed={id === settings.scale} onClick={() => editSettings({ scale: id })}>{SCALE_LABELS[id]}</button>)}
            </div>
          </fieldset>
          <fieldset>
            <legend className="field-label">Группировка</legend>
            <div className="segmented" role="group" aria-label="Группировка">
              {GROUPINGS.map(id => <button key={id} type="button" className={id === settings.grouping ? 'is-active' : undefined} aria-pressed={id === settings.grouping} onClick={() => editSettings({ grouping: id })}>{GROUPING_LABELS[id]}</button>)}
            </div>
          </fieldset>
          <div className="roadmap-settings-fields">
            <div className="field"><span className="field-label">Подразделение</span><TaskDivisionSelect divisions={[...lookup.divisions.values()]} value={settings.division} onChange={division => editSettings({ division })} compact /></div>
            <label className="field"><span className="field-label">Статус</span>
              <select className="input" value={settings.status} onChange={event => {
                const next = event.target.value as RoadmapStatus
                editSettings({ status: next, ...(next === 'done' || next === 'cancelled' ? { showDone: true } : {}) })
              }}>
                {ROADMAP_STATUSES.map(value => <option key={value} value={value}>{value === '' ? 'Все статусы' : value === 'cancelled' ? 'Отменена' : TASK_STATUS_LABELS[value]}</option>)}
              </select>
            </label>
            {loadTasks && <div className="field"><span className="field-label">Период</span><PeriodControl groupPresets value={settings.period} onChange={period => editSettings({ period })} label="Период Роадмапа" today={lookup.today} /></div>}
          </div>
          <label className="check-row"><input type="checkbox" checked={settings.showDone} onChange={event => editSettings({ showDone: event.target.checked, ...(!event.target.checked && (settings.status === 'done' || settings.status === 'cancelled') ? { status: '' } : {}) })} />Показывать завершённые</label>
          <label className="check-row"><input type="checkbox" checked={settings.narrowLabels} onChange={event => editSettings({ narrowLabels: event.target.checked })} />Узкая колонка названий</label>
          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => editSettings({ scale: 'weeks', grouping: 'responsible', division: null, status: '', showDone: false, narrowLabels: false, period: { preset: 'month', from: '', to: '' } })}>Сбросить</button>
            <button type="button" className="btn btn-primary" onClick={() => {
              setScale(settings.scale)
              setGrouping(settings.grouping)
              divisions.setTaskSelection(settings.division)
              setStatus(settings.status)
              setShowDone(settings.showDone)
              setNarrowLabels(settings.narrowLabels)
              const next = settings.period
              if (next.preset !== periodPreset || next.from !== periodFrom || next.to !== periodTo) choosePeriod(next)
              setSettings(null)
            }}>Применить</button>
          </div>
        </div>
      </TaskCardDialog>}

      {error != null && (
        <div className="roadmap-error">
          <ErrorNote error={error} lookup={lookup} />
          <button type="button" className="link-button" onClick={() => setError(null)}>
            Скрыть
          </button>
        </div>
      )}

      {loading ? <p className="muted" role="status">Загружаем задачи…</p> : roadmap.rowCount > 0 ? (
        <RoadmapBoard
          roadmap={roadmap}
          scale={scale}
          grouping={grouping}
          today={lookup.today}
          draggable={draggable}
          saving={saving}
          onOpen={onOpenTask ?? openTask}
          onToday={() => choosePeriod(presetPeriod('month', lookup.today))}
          onSaveDue={(change) => void saveDue(change)}
        />
      ) : (
        <p className="card list-empty" role="status">
          {query || status || taskDivisionSelection(divisions) ? 'По этим условиям задач со сроками нет.' : loadTasks ? 'В выбранном периоде нет задач со сроками.' : visible.length === 0
            ? 'Нет задач со сроками.'
            : 'Нет открытых задач со сроками. Завершённые и отменённые скрыты — их можно показать в настройках отображения.'}
        </p>
      )}
    </div>
  )
}
