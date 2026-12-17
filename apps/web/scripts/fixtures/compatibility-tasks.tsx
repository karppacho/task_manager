// Synthetic UI wiring only. Server window/notifications policies are verified by the existing database suites.
import { useCallback, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Task, TaskArchiveQuery } from '@task-manager/shared/model'
import { api } from '../../src/api'
import { mockApi } from '../../src/api/mock'
import { taskExtrasApi } from '../../src/api/server'
import { AppActionsProvider } from '../../src/appActions'
import { TasksPage } from '../../src/components/TasksPage'
import { NotificationBell } from '../../src/notifications/NotificationBell'
import { buildLookup, resolveTask, upsertTasks } from '../../src/workspace'
import '../../src/styles.css'

const base = await mockApi.loadWorkspace()
const example = base.tasks[0]!
const make = (id: string, title: string, completedAt: string | null): Task => ({
  ...example, id, title, authorId: base.me.id, responsibleId: base.me.id, parentId: null,
  status: completedAt ? 'done' : 'in_progress', completedAt, priority: 'normal', coexecutorIds: [],
})
const open = make('g-open', 'Г Открытая', null)
const recent = make('g-recent', 'Г Недавняя', '2026-11-04T12:00:00Z')
const border = make('g-border', 'Г Граница', '2026-10-06T21:00:00Z')
const older = [1, 2, 3].map((id) => make(`g-old-${id}`, `Г Старый ${id}`, `2026-09-0${id}T12:00:00Z`))
const fixture = window as typeof window & { gQueries: Partial<TaskArchiveQuery>[]; gSetBell: (count: number) => void }
fixture.gQueries = []
api.archive = async (query) => {
  fixture.gQueries.push({ ...query })
  return query.before === 'g-page-2' ? { tasks: [older[1]!, older[2]!], next: null } : { tasks: [older[0]!, older[1]!], next: 'g-page-2' }
}
api.tasksByIds = async () => ({ tasks: [] })
taskExtrasApi.search = async () => ({ taskIds: [] })

function Fixture() {
  const [workspace, setWorkspace] = useState({ ...base, tasks: [open, recent, border, older[0]!], doneSince: '2026-10-06T21:00:00Z' })
  const [view, setView] = useState<'board' | 'list' | 'places'>('list')
  const [bell, setBell] = useState(2)
  fixture.gSetBell = setBell
  const keepTasks = useCallback((tasks: readonly Task[]) => setWorkspace((previous) => upsertTasks(previous, tasks) as typeof previous), [])
  const lookup = useMemo(() => buildLookup(workspace, new Date('2026-11-05T12:00:00Z')), [workspace])
  const actions = { openTask() {}, newTask() {}, openTasksFor() {}, reload: async () => {}, viewer: workspace.me,
    ensureTask: async () => null, keepTasks }
  return <AppActionsProvider actions={actions}>
    <NotificationBell unread={bell} onOpen={() => {}} />
    <TasksPage workspace={workspace} lookup={lookup} visible={workspace.tasks.map((task) => resolveTask(task, lookup))}
      viewer={workspace.me} onViewerChange={() => {}} view={view} onView={setView} placesVisible={false}
      unitId={null} onUnitChange={() => {}} responsibleId="" onResponsibleChange={() => {}} onOpen={() => {}} onCreate={() => {}} />
  </AppActionsProvider>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
