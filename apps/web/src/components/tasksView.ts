// The view of «Задачи» (decision 30.10, evening): «Отделы» — the screen «Отделы и офисы», for those it is shown to — then «Канбан»
// and «Список». It lives in the address (`?view=`); what the address does not say comes from the view last chosen on this device.
// MainScreen keeps it: the left menu and «Открыть задачи →» switch it too.

export type TasksView = 'places' | 'board' | 'list'

const VIEWS: readonly TasksView[] = ['places', 'board', 'list']

/** The view chosen on the switch. A key of its own: «Отделы» opens the first time for those who had chosen «Список» before. */
export const VIEW_KEY = 'tasks.view2'
/** The choice before «Отделы» came: 'list' or nothing. */
export const OLD_VIEW_KEY = 'tasks.view'

/** Address values are untrusted (old links, hand edits): anything unknown is no view. */
export function parseView(raw: string): TasksView | null {
  return VIEWS.find((view) => view === raw) ?? null
}

/**
 * An explicit saved choice wins. New visits open a list; departments/offices now have their own Overview entry.
 */
export function initialView(stored: string | null, old: string | null, placesVisible: boolean): TasksView {
  const chosen = parseView(stored ?? '')
  if (chosen && effectiveView(chosen, placesVisible) === chosen) return chosen
  return old === 'board' ? 'board' : 'list'
}

/** What is shown: «Отделы» asked for by someone who does not see that screen (an old link, «Смотреть как» in the demo) is «Канбан». */
export function effectiveView(requested: TasksView, placesVisible: boolean): TasksView {
  return requested === 'places' && !placesVisible ? 'board' : requested
}

/**
 * The parameters that move an old address of «Отделы и офисы» — a tab of «Сотрудники» until 30.10, `?s=people&tab=places` — to the
 * view «Отделы» of «Задачи»; null for any other address.
 */
export function movedPlacesAddress(search: string): Record<string, string | null> | null {
  const params = new URLSearchParams(search)
  if (params.get('s') !== 'people' || params.get('tab') !== 'places') return null
  return { s: null, tab: null, view: 'places' }
}

/** Local defaults for what the address does not say; storage can be missing or blocked, then they are per visit. */
export function loadSetting(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function saveSetting(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Not remembered; the control still works for this visit.
  }
}
