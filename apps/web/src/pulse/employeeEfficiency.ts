import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { canSeePulse, type EmployeeEfficiency, type EmployeeEfficiencyDto, type UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { DEMO } from '../api'
import { request } from '../api/http'
import { contentGeneration, useContentGeneration } from '../personalData'
import { isCurrentSession, onSessionEnded, sessionRevision } from '../pwa/session'

export type EfficiencyDetails = Pick<EmployeeEfficiencyDto, 'from' | 'to'> & { person: EmployeeEfficiency }

const EMPTY: ReadonlyMap<string, EfficiencyDetails> = new Map()

/** One authorised batch per page, independent of filters or the chosen Pulse period. */
export function useEmployeeEfficiency(source: object, lookup: Lookup, viewer: UserDto, enabled = true): ReadonlyMap<string, EfficiencyDetails> {
  const content = useContentGeneration()
  const session = useSyncExternalStore(onSessionEnded, sessionRevision)
  const audience = useMemo(() => JSON.stringify([viewer.id, ...[...lookup.users.keys()].filter(id => canSeePulse(lookup.org, viewer, id)).sort()]), [lookup.users, lookup.org, viewer])
  const key = useMemo(() => ({ audience, today: lookup.today, content, session }), [audience, lookup.today, content, session])
  const [snapshot, setSnapshot] = useState<{ key: typeof key; people: ReadonlyMap<string, EfficiencyDetails> }>()
  useEffect(() => {
    if (DEMO || !enabled || !isCurrentSession(key.session)) return
    const change = new AbortController()
    let loading = false
    async function refresh() {
      if (loading || document.hidden) return
      loading = true
      try {
        const { from, to, people } = await request<EmployeeEfficiencyDto>('GET', '/pulse/efficiency', undefined, { signal: change.signal })
        if (!change.signal.aborted && isCurrentSession(key.session) && key.content === contentGeneration()) {
          setSnapshot({ key, people: new Map(people.map(person => [person.userId, { from, to, person }])) })
        }
      } catch {
        if (!change.signal.aborted) setSnapshot(undefined)
      } finally { loading = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      change.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [key, source, enabled])
  return enabled && snapshot?.key === key ? snapshot.people : EMPTY
}
