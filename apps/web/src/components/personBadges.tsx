import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LOAD_LEVEL_LABELS, type LoadLevel, type WorkspaceDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'
import { contentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { Sheet } from './ui'
import './personBadges.css'

interface BadgeContext {
  loads: Record<string, LoadLevel>
  refreshWorkloads(): void
  reasons: Map<string, string[]>
  show(userId: string, name: string): void
}
const Context = createContext<BadgeContext>({ loads: {}, reasons: new Map(), show: () => undefined, refreshWorkloads: () => undefined })

export const useRefreshWorkloads = () => useContext(Context).refreshWorkloads

export function PersonBadgesProvider({ workspace, children }: { workspace: WorkspaceDto; children: ReactNode }) {
  const publication = workspace.weeklyAwards
  const seed = workspace.briefWorkloads
  const [refreshed, setRefreshed] = useState<{ seed: typeof seed; loads: BadgeContext['loads'] } | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => { pending.current?.abort(); pending.current = null }, [seed])
  const refreshWorkloads = useCallback(() => {
    if (DEMO || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    const session = sessionRevision(), content = contentGeneration()
    const current = () => pending.current === controller && session === sessionRevision() && content === contentGeneration()
    // A failed read leaves the status unknown until the next refresh.
    setRefreshed({ seed, loads: {} })
    void request<BadgeContext['loads']>('GET', '/pulse/brief-workloads', undefined, { signal: controller.signal })
      .then(loads => { if (current()) setRefreshed({ seed, loads }) })
      .catch(() => undefined)
      .finally(() => { if (pending.current === controller) pending.current = null })
  }, [seed])
  const [now, setNow] = useState(Date.now)
  const [selected, select] = useState<{ userId: string; name: string } | null>(null)
  useEffect(() => {
    if (!publication) return
    const delay = Date.parse(publication.expiresAt) - Date.now()
    if (delay <= 0) { setNow(Date.now()); return }
    const timer = window.setTimeout(() => setNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [publication?.expiresAt])
  const reasons = useMemo(() => {
    const values = new Map<string, string[]>()
    if (publication && Date.parse(publication.expiresAt) > Math.max(now, Date.now())) {
      for (const row of publication.result.rows) values.set(row.userId, [`Пятёрка недели · ${row.place}-е место`])
      const id = publication.result.colleagues?.userId
      if (id) values.set(id, [...values.get(id) ?? [], 'Победитель недели по мнению коллег'])
    }
    return values
  }, [publication, now])
  const loads = refreshed && refreshed.seed === seed ? refreshed.loads : seed ?? {}
  return <Context.Provider value={{ loads, refreshWorkloads, reasons, show: (userId, name) => select({ userId, name }) }}>
    {children}
    {selected && reasons.has(selected.userId) && <Sheet title="Награды недели" caption={selected.name} onClose={() => select(null)}>
      <ul>{reasons.get(selected.userId)!.map(reason => <li key={reason}>{reason}</li>)}</ul>
    </Sheet>}
  </Context.Provider>
}

export function PersonStatus({ userId }: { userId: string }) {
  const state = useContext(Context).loads[userId]
  const label = state && LOAD_LEVEL_LABELS[state]
  return label ? <span className={`person-load person-load-${state}`}>{label}</span> : null
}

/** A full-row primary action and an avatar action occupy separate native buttons. */
export function PersonActionRow({ className, children, label, title, onSelect, anchor, employeeId, keepInputFocus }: {
  className: string; children: ReactNode; label: string; title?: string; onSelect(): void; anchor?: string; employeeId?: string; keepInputFocus?: boolean
}) {
  return <div className={`${className} person-action-row`} data-help={anchor}>
    <button type="button" className="person-row-action" aria-label={label} title={title} data-open-employee={employeeId}
      onMouseDown={keepInputFocus ? event => event.preventDefault() : undefined} onClick={onSelect} />
    {children}
  </div>
}

export function DecoratedAvatar({ userId, name, children }: { userId: string; name: string; children: ReactNode }) {
  const { reasons, show, loads } = useContext(Context)
  if (!reasons.has(userId) && !loads[userId]) return <>{children}</>
  return <span className="person-badges">
    {reasons.has(userId) ? <button type="button" className="person-award-action" aria-label={`Открыть награду · ${name}`}
      onMouseDown={event => event.preventDefault()} onClick={event => { event.stopPropagation(); show(userId, name) }}>
      {children}<span className="person-crown" aria-hidden="true">👑</span>
    </button> : children}
    <PersonStatus userId={userId} />
  </span>
}
