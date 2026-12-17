import type { Task } from '@task-manager/shared/model'
import type { TaskSelection } from './useBulkSelection'

export function TaskSelector({ task, selection }: { task: Task; selection?: TaskSelection }) {
  if (!selection) return <span className={`check${task.status === 'done' ? ' is-checked' : ''}`} aria-hidden="true" />
  return <label className="task-selector"><input type="checkbox" aria-label={`Выбрать задачу: ${task.title}`} checked={selection.ids.has(task.id)} disabled={selection.disabled} onChange={() => selection.toggle(task.id)} /></label>
}
