import { TaskDivision, type DivisionDto } from '@task-manager/shared/model'
import { upgradeTaskDivision } from './model'

/** Creations and old drafts require a live choice; only edits can retain their original archived context. */
export function taskContextProblem(value: object, divisions: ReadonlyMap<string, DivisionDto>, originalId?: string | null): string | null {
  const parsed = TaskDivision.safeParse(upgradeTaskDivision(value))
  if (!parsed.success) return 'Подразделение задачи не согласовано с режимом. Выберите контекст заново.'
  if (parsed.data.divisionScope !== 'division') return null
  const division = divisions.get(parsed.data.divisionId)
  return !division || division.archivedAt && division.id !== originalId ? 'Подразделение недоступно или архивировано. Выберите действующее подразделение.' : null
}
