import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { employeeTaskCategory, employeeTaskExecutorIds, employeeTaskState, type Task, type UserDto } from '@task-manager/shared/model'
import { Avatar } from '../components/TaskParts'
import { ErrorNote, Sheet } from '../components/ui'
import { formatDue } from '../dates'
import { findUser, fullName, treePeople, type Lookup } from '../workspace'
import { EMPLOYEE_CATEGORIES, EMPLOYEE_STATES, type EmployeeTarget } from './employeeNavigation'
import { TeamTreeCard } from './TeamTreeCard'
import { useEmployeeEfficiency } from '../pulse/employeeEfficiency'
import { TreeCanvas } from './TreeCanvas'
import { chooseTeamTreeLayout, defaultTeamTreeView, projectTeamTree, scopedTeamTasks, toggleTeamBranch, type TeamTreeLayout, type TeamTreeViewState } from './teamTreeModel'
import { useEmployeeTasks } from './useEmployeeTasks'
import './teamTree.css'

export type { TeamTreeViewState } from './teamTreeModel'

export interface TeamTreePageProps {
  lookup: Lookup
  viewer: UserDto
  /** A must replace this identity on actual workspace/access changes, not on clock ticks. */
  dataSource: object
  /** Already authorized workspace tasks, used only for an optional common-task example. */
  tasks?: readonly Task[]
  onOpenEmployee: (target: EmployeeTarget) => void
  onOpenTask: (taskId: string) => void
  /** Controlled selection/expansion. A owns restoration, scroll and history. */
  viewState?: TeamTreeViewState
  onViewStateChange?: (next: TeamTreeViewState) => void
  employeeDivisionId?: string | null
}

const TREE_TOUR = { anchor: 'people.tree-person' }

/** Standalone B26 view. It never mounts profile/admin/Pulse or modifies routes/history. */
export function TeamTreePage({ lookup, viewer, dataSource, tasks = [], onOpenEmployee, onOpenTask, viewState, onViewStateChange, employeeDivisionId = null }: TeamTreePageProps) {
  const directory = treePeople(lookup)
  const [localView, setLocalView] = useState(() => defaultTeamTreeView(directory, employeeDivisionId))
  const view = viewState ?? localView
  const tree = projectTeamTree(directory, view, employeeDivisionId)
  const [selected, setSelected] = useState<string | null>(() => tree.allRows.find(row => row.depth === 1 && row.reportCount > 0)?.id ?? null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const page = useRef<HTMLElement>(null)
  const [adaptation, setAdaptation] = useState<{ width: number; layout: TeamTreeLayout | null }>({ width: 0, layout: null })
  // This view can sit beside A's menu. JS and CSS must use the same available component width.
  useLayoutEffect(() => {
    const element = page.current
    if (!element) return
    let maxScrollbarGutter = 0
    const measure = () => {
      maxScrollbarGutter = Math.max(maxScrollbarGutter, window.innerWidth - document.documentElement.clientWidth)
      const width = element.getBoundingClientRect().width
      setAdaptation(previous => {
        const layout = chooseTeamTreeLayout(previous.layout, width, maxScrollbarGutter)
        return previous.width === width && previous.layout === layout ? previous : { width, layout }
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element, { box: 'border-box' })
    measure()
    return () => observer.disconnect()
  }, [])
  const { width } = adaptation
  const layout = adaptation.layout ?? 'mobile'
  const mobile = layout === 'mobile'
  const viewerKey = JSON.stringify([viewer.id, viewer.role, viewer.disabled, viewer.isAdmin, viewer.rights ?? []])
  const source = useMemo(() => ({ dataSource, viewerKey }), [dataSource, viewerKey])
  // Search, expansion and directory filters project this one batch without repeating the request.
  const model = useEmployeeTasks(source, { lookup, viewer }, { state: view.state })
  const efficiency = useEmployeeEfficiency(source, lookup, viewer)
  const employees = new Map(model.data?.employees.map(employee => [employee.employeeId, employee]))
  const aggregate = model.data ? scopedTeamTasks(model.data, tree.scopeIds) : null
  const ready = aggregate?.complete === true
  const metrics = ready ? employees : new Map()
  const common = ready ? tasks.find(task => aggregate.ids.common.has(task.id)
    && employeeTaskCategory(task) === 'common' && employeeTaskState(task) === view.state) : undefined
  const rows = new Map(tree.rows.map(row => [row.id, row]))
  const reports = new Map(tree.allRows.map(row => [row.id, row.reportCount]))
  const update = (next: TeamTreeViewState) => {
    if (!viewState) setLocalView(next)
    onViewStateChange?.(next)
  }
  const open = (target: EmployeeTarget) => { setSelected(target.employeeId); onOpenEmployee(target) }
  const card = (id: string, root = false) => <TeamTreeCard user={tree.users.get(id)!} parentId={tree.parents.get(id) ?? null}
    root={root} anchor={id === tree.roots[0] ? TREE_TOUR.anchor : undefined} found={tree.search?.found.has(id) === true} selected={selected === id} reportCount={reports.get(id) ?? 0}
    expanded={rows.get(id)?.expanded ?? false} searching={tree.search !== null} metrics={metrics.get(id)} efficiency={efficiency.get(id)} state={view.state}
    onToggle={() => { setSelected(id); update(toggleTeamBranch(view, id)) }} onOpen={open} />

  function desktopBranch(id: string): ReactNode {
    if (!tree.visible.has(id)) return null
    const children = (tree.children.get(id) ?? []).filter(child => tree.visible.has(child))
    return <div className="desktop-branch-node" data-depth={rows.get(id)!.depth}>{card(id, rows.get(id)!.depth === 0)}
      {children.length > 0 && <div className="desktop-descendants">{children.map(child => <div key={child}>{desktopBranch(child)}</div>)}</div>}
    </div>
  }
  function mobileBranch(id: string): ReactNode {
    if (!tree.visible.has(id)) return null
    const depth = rows.get(id)!.depth
    const children = (tree.children.get(id) ?? []).filter(child => tree.visible.has(child))
    return <li className="mobile-item" key={id} data-depth={depth} style={{ '--depth': depth } as CSSProperties}>{card(id, depth === 0)}
      {children.length > 0 && <ul className="mobile-children">{children.map(mobileBranch)}</ul>}
    </li>
  }
  const status = EMPLOYEE_STATES.find(state => state.id === view.state)!.label

  const allCollapsed = tree.branches.every(id => view.collapsedIds.includes(id))
  const treeControls = <>
    <label className="team-status-select">
      <select className="input" aria-label="Статус задач в дереве" value={view.state} onChange={event => {
        const next = EMPLOYEE_STATES.find(item => item.id === event.target.value)
        if (next) update({ ...view, state: next.id })
      }}>
        {EMPLOYEE_STATES.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </label>
    <button type="button" className="chip" data-expand-all={allCollapsed || undefined} data-collapse-all={!allCollapsed || undefined}
      disabled={!!tree.search || tree.branches.length === 0}
      onClick={() => update({ ...view, collapsedIds: allCollapsed ? [] : tree.branches, camera: undefined })}>
      {allCollapsed ? 'Развернуть всё' : 'Свернуть всё'}
    </button>
    {directory.some(user => user.disabled) && <button type="button" className={`chip${view.showDisabled ? ' is-active' : ''}`}
      data-show-disabled aria-pressed={view.showDisabled} onClick={() => update({ ...view, showDisabled: !view.showDisabled, camera: undefined })}>
      Отключённые
    </button>}
  </>

  return <section className="team-tree-page" ref={page} data-layout={layout} data-narrow={width > 900 && width <= 1050}>
    <header className="page-head team-head"><h1><span className="marker">Дерево команды</span></h1></header>
    <div className="team-toolbar">
      <label className="search team-search" data-help="people.search"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
        <input type="search" data-tree-search value={view.query} onChange={event => update({ ...view, query: event.target.value, camera: undefined })} placeholder="Имя или роль" aria-label="Поиск по имени и роли" />
      </label>
      <div className="tree-actions">{treeControls}</div>
      <button type="button" className="chip team-filter-button" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>
        Фильтры
      </button>
    </div>
    {filtersOpen && <Sheet title="Фильтры дерева" onClose={() => setFiltersOpen(false)}>
      <div className="tree-actions team-sheet-controls">{treeControls}</div>
    </Sheet>}
    {tree.search && <p className="tree-context" role="status">{tree.search.found.size} найдено · показаны сотрудники и их руководители</p>}
    <div className="team-layout">
      <section className="tree-panel" aria-label="Личные руководители и команда">
        {model.unavailable ? <p className="card tree-load-note" role="status">Задачи команды доступны в рабочей версии с сервером.</p>
          : model.error != null ? <div className="card tree-load-note" role="alert"><ErrorNote error={model.error} /><button type="button" className="chip" onClick={model.retry}>Повторить</button></div>
          : model.loading ? <p className="card tree-load-note" role="status">Загружаем задачи команды…</p>
          : !ready && <div className="card tree-load-note" role="status">Некоторые показатели недоступны. <button type="button" className="chip" onClick={model.retry}>Обновить</button></div>}
        {tree.rows.length === 0 ? <div className="card tree-empty"><p>{tree.search ? 'Никого не нашли. Попробуйте другое имя или роль.' : 'В компании пока нет сотрудников.'}</p>{tree.search && <button type="button" className="chip" onClick={() => update({ ...view, query: '', camera: undefined })}>Сбросить поиск</button>}</div>
          : mobile ? <ul className="mobile-tree" aria-label="Команда по личным руководителям">{tree.roots.map(mobileBranch)}</ul>
          : <div className="desktop-tree"><TreeCanvas revision={tree.rows.map(row => `${row.id}:${tree.parents.get(row.id) ?? ''}`).join('|')} camera={view.camera}
            onCameraChange={camera => update({ ...view, camera })}>
            {tree.roots.filter(id => tree.visible.has(id)).map(id => <div key={id}>{desktopBranch(id)}</div>)}
          </TreeCanvas></div>}
      </section>
      <aside className="team-aside" aria-label="Сводка задач команды">
        <details className="card summary-card" aria-busy={model.loading}>
          <summary className="summary-top"><span>Задачи в команде</span><span className="summary-total" data-summary-total>{ready ? aggregate.total.size : '—'}</span></summary>
          <p className="summary-context">{status} · {tree.rows.length} из {tree.allRows.length} сотрудников в дереве</p>
          <dl className="summary-categories">{EMPLOYEE_CATEGORIES.map(({ id, label }) => <div key={id}><dt>{label}</dt><dd data-summary-category={id}>{ready ? aggregate.ids[id].size : '—'}</dd></div>)}</dl>
          <p className="summary-note">Общие задачи считаются один раз.</p>
        </details>
        <section className="card legend-card"><details>
          <summary>Как читать дерево</summary>
          <dl className="tree-legend"><div><dt>Поставлены ему</dt><dd>Задачи от других сотрудников, независимо от должности автора.</dd></div><div><dt>Поставил себе</dt><dd>Автор и единственный исполнитель — сам сотрудник.</dd></div><div><dt><span className="tag task-card-shared">Общие</span></dt><dd>Несколько уникальных исполнителей. Наблюдатели не считаются исполнителями.</dd></div></dl>
          {common && <div className="common-example"><span className="tag task-card-shared">Общая</span><button type="button" className="common-title" onClick={() => onOpenTask(common.id)}>{common.title}</button>
            <dl className="example-facts"><div><dt>Автор</dt><dd>{fullName(findUser(lookup, common.authorId))}</dd></div><div><dt>Исполнители · {employeeTaskExecutorIds(common).length}</dt><dd className="example-executors">{employeeTaskExecutorIds(common).map(id => <span key={id}><Avatar user={findUser(lookup, id)} />{fullName(findUser(lookup, id))}</span>)}</dd></div><div><dt>Срок</dt><dd>{formatDue(common, lookup.today, false, true)}</dd></div></dl>
            <p className="summary-note">В сводке эта общая задача учтена один раз.</p>
          </div>}
        </details></section>
      </aside>
    </div>
  </section>
}
