import type { Lookup } from '../workspace'
import type { TaskFormValues } from './TaskForm'

export function visibilityChange(mode: 'private' | 'open', ids: string[], reports: readonly { id: string }[], editing: boolean): Partial<TaskFormValues> {
  const responsibleIds = mode === 'open' ? ids.filter(id => reports.some(person => person.id === id)) : ids.slice(0, 1)
  return {
    visibility: mode, responsibleId: responsibleIds[0] ?? '', responsibleIds,
    // Updates clear a saved task's former audience. Creation keeps the choice in its local draft.
    ...(editing ? { audienceOfficeIds: [], audienceUnitIds: [] } : {}),
  }
}

export function officeAudienceChoices(lookup: Pick<Lookup, 'divisions' | 'offices'>) {
  const divisions = [...lookup.divisions.values()].filter(division => !division.archivedAt && division.officeIds.length)
  const grouped = new Set(divisions.flatMap(division => division.officeIds))
  const standaloneOfficeIds = [...lookup.offices.keys()].filter(id => !grouped.has(id))
  return { divisions, standaloneOfficeIds }
}

export function toggleAudienceIds(selected: string[], items: readonly string[], checked: boolean): string[] {
  return checked ? [...new Set([...selected, ...items])] : selected.filter(id => !items.includes(id))
}
