import { useCallback, useEffect, useRef, useState } from 'react'
import { onTaskUnavailable } from './personalData'
import type { TasksResponse } from '@task-manager/shared/model'

// Unsent text (a new task, a chat message) survives closing the form or the tab: localStorage, one
// entry per key. Storage may be missing or full (private mode, quota): then drafts just do not persist.
//
// A device may be shared: every key carries the id of the person it belongs to, so whoever signs in next never finds, restores
// or overwrites someone else's text. «Выйти» drops all of them (clearDrafts); «Сессия закончилась» does not, so the same person signing
// in again goes on where they stopped.

const PREFIX = 'tm:draft:'
const versions = new Map<string, number>()

/** Invalidate mounted composers as well as persisted task/subtask drafts. New mounts can write a fresh draft. */
export function purgeTaskDrafts(ids: readonly string[], storage?: Pick<Storage, 'length' | 'key' | 'removeItem'>, userId?: string): void {
  const removed = new Set(ids)
  const matches = (key: string) => /^(chat|subtask):/.test(key) && (!userId || key.split(':')[1] === userId) && removed.has(key.split(':').at(-1)!)
  const ours = new Set([...versions.keys()].filter(matches))
  try {
    const store = storage ?? window.localStorage
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key?.startsWith(PREFIX) && matches(key.slice(PREFIX.length))) ours.add(key.slice(PREFIX.length))
    }
    for (const key of ours) store.removeItem(PREFIX + key)
  } catch { /* No persisted drafts. */ }
  for (const key of ours) versions.set(key, (versions.get(key) ?? 0) + 1)
}
onTaskUnavailable((ids) => purgeTaskDrafts(ids))

/** Reconnection can have missed the removal event; verify saved task drafts against current visibility. */
export async function reconcileTaskDrafts(userId: string, load: (ids: string[]) => Promise<TasksResponse>): Promise<void> {
  const ids = new Set<string>()
  try {
    const store = window.localStorage
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key?.startsWith(`${PREFIX}chat:${userId}:`) || key?.startsWith(`${PREFIX}subtask:${userId}:`)) {
        const id = key.split(':').at(-1)!
        if (/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)) ids.add(id)
      }
    }
  } catch { return }
  const pending = [...ids]
  for (let start = 0; start < pending.length; start += 100) {
    const batch = pending.slice(start, start + 100), response = await load(batch)
    const present = new Set(response.tasks.map((task) => task.id))
    purgeTaskDrafts(batch.filter((id) => !present.has(id)), undefined, userId)
  }
}

/** The draft of a new task: of this person, and — a form opened for a colleague — for that colleague. */
export const newTaskDraftKey = (meId: string, forId?: string): string => (forId ? `new-task:${meId}:for:${forId}` : `new-task:${meId}`)

/** The unsent message in a chat (`chatKey`: 'general', a task id or a group chat id). */
export const chatDraftKey = (meId: string, chatKey: string): string => `chat:${meId}:${chatKey}`

/** The unsent form of a new subtask of one task. */
export const subtaskDraftKey = (meId: string, taskId: string): string => `subtask:${meId}:${taskId}`

export function loadDraft<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(PREFIX + key)
    return raw === null ? null : (JSON.parse(raw) as T)
  } catch {
    return null
  }
}

/** Saves `value`, or removes the draft when it is null. */
export function saveDraft<T>(key: string, value: T | null): void {
  try {
    if (value === null) window.localStorage.removeItem(PREFIX + key)
    else window.localStorage.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    // No storage: the draft lives only as long as the form.
  }
}

/** Every draft of this browser, whoever's: on «Выйти», for the next person to sign in here. Anything else in the storage stays. */
export function clearDrafts(storage?: Pick<Storage, 'length' | 'key' | 'removeItem'>): void {
  try {
    const store = storage ?? window.localStorage
    const ours: string[] = []
    // Collected first: removing while counting would skip the key that moves into the freed place.
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i)
      if (key !== null && key.startsWith(PREFIX)) ours.push(key)
    }
    for (const key of ours) store.removeItem(key)
  } catch {
    // No storage: nothing was kept.
  }
}

/**
 * A form value kept as a draft under `key` (null = no draft, plain state). Starts from the saved draft
 * when there is one (`restored` is then true), saves every change, and drops the draft when the value
 * is empty again or on `clear()` (after sending).
 */
export function useDraft<T>(key: string | null, initial: T, isEmpty: (value: T) => boolean): {
  value: T
  set: (next: T | ((current: T) => T)) => void
  clear: () => void
  restored: boolean
} {
  const [restored] = useState(() => key !== null && loadDraft<T>(key) !== null)
  const [value, setValue] = useState<T>(() => (key === null ? null : loadDraft<T>(key)) ?? initial)
  const keyRef = useRef(key)
  keyRef.current = key
  const version = useRef({ key, version: key === null ? 0 : versions.get(key) ?? 0 })
  if (version.current.key !== key) version.current = { key, version: key === null ? 0 : versions.get(key) ?? 0 }
  if (key !== null && !versions.has(key)) versions.set(key, 0)

  useEffect(() => {
    if (key === null) return
    if (version.current.version !== (versions.get(key) ?? 0)) return
    saveDraft(key, isEmpty(value) ? null : value)
    // isEmpty is a pure helper; only the value and the key matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, value])

  const clear = useCallback(() => {
    if (keyRef.current !== null) saveDraft(keyRef.current, null)
    setValue(initial)
    // `initial` is the form's starting value; a new one comes with a new key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { value, set: setValue, clear, restored }
}
