import { useState } from 'react'
import type { Task } from '@task-manager/shared/model'
import { sessionRevision } from '../pwa/session'

export interface TaskSelection {
  ids: ReadonlySet<string>
  disabled: boolean
  toggle: (id: string) => void
}

/** No persisted IDs and no task-open/read side effects; a new list scope starts with an empty selection. */
export function useBulkSelection(tasks: readonly Task[], scope: string) {
  const context = `${sessionRevision()}|${scope}`
  const [state, setState] = useState<{ context: string; ids: Set<string> }>({ context, ids: new Set() })
  const [busy, setBusy] = useState(false)
  const visible = new Set(tasks.map(task => task.id))
  const ids = new Set(state.context === context ? [...state.ids].filter(id => visible.has(id)) : [])
  // Discard the old IDs, so returning to an earlier filter cannot restore a stale selection.
  if (state.context !== context || ids.size !== state.ids.size) setState({ context, ids })
  const selected = [...new Map(tasks.filter(task => ids.has(task.id)).map(task => [task.id, task])).values()]
  const remove = (removed: readonly string[]) => setState(current => ({ context, ids: new Set(current.context === context ? [...current.ids].filter(id => !removed.includes(id) && visible.has(id)) : []) }))
  const selection: TaskSelection = {
    ids, disabled: busy,
    toggle: id => {
      if (busy || !visible.has(id)) return
      setState(current => {
        const next = new Set(current.context === context ? [...current.ids].filter(value => visible.has(value)) : [])
        if (next.has(id)) next.delete(id); else next.add(id)
        return { context, ids: next }
      })
    },
  }
  return { context, selected, selection, remove, clear: () => setState({ context, ids: new Set() }), setBusy }
}

export type BulkSelection = ReturnType<typeof useBulkSelection>
