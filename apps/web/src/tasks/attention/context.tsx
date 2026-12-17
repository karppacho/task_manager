import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useLive } from '../../chat'
import { contentGeneration, taskWasRemoved, useContentGeneration } from '../../personalData'
import { sessionRevision } from '../../pwa/session'
import { attentionSource } from './source'
import { NO_ATTENTION } from './model'
import { AttentionStore } from './store'
import './attention.css'

export const attentionScope = () => `${sessionRevision()}|${contentGeneration()}`
const Context = createContext<AttentionStore | null>(null)

export function AttentionProvider({ children }: { children: ReactNode }) {
  const content = useContentGeneration()
  const [store] = useState(() => new AttentionStore(attentionSource, attentionScope, taskWasRemoved))
  useEffect(() => { store.resume(); store.clear(); store.signal(); return () => { store.pause(); store.clear() } }, [store, content])
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') { store.resume(); store.signal() } else store.pause() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    return () => { document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', visible) }
  }, [store])
  useLive(event => { if (event.type === 'task.attention.changed') store.signal() })
  return <Context value={store}>{children}</Context>
}

export function useTaskAttention() {
  const store = useContext(Context)
  if (!store) throw new Error('Task attention requires AttentionProvider')
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  return { ...state, tasks: state.scope === attentionScope() ? state.tasks : NO_ATTENTION, error: state.scope === attentionScope() ? state.error : null, refresh: store.refresh }
}
