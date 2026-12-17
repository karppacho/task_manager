import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { PeriodSelection, PulseRangeDto, RatingRangeDto } from '@task-manager/shared/model'
import { ratingApi } from '../api/server'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import { pulseApi } from './api'

interface ReadState<T> { data: T | null; loading: boolean; error: unknown }
interface Snapshot {
  key: object | null
  revision: string
  rating: ReadState<RatingRangeDto>
  pulse: ReadState<PulseRangeDto>
}
const empty = <T,>(): ReadState<T> => ({ data: null, loading: false, error: null })
const revisionNow = () => `${sessionRevision()}|${contentGeneration()}`
const readers = { rating: ratingApi.forPeriod, pulse: pulseApi.tableForPeriod }

/** Per mounted page, with separate failures and no cache crossing workspace or authentication boundaries. */
export function createCombinedAnalyticsLoader(read = readers, revision = revisionNow) {
  let value: Snapshot = { key: null, revision: '', rating: empty(), pulse: empty() }
  let sequence = 0
  let controller: AbortController | undefined
  const listeners = new Set<() => void>()
  const publish = (next: Snapshot) => { value = next; for (const listener of listeners) listener() }
  const clear = () => {
    sequence++
    controller?.abort()
    controller = undefined
    publish({ key: null, revision: '', rating: empty(), pulse: empty() })
  }
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    clear,
    async load(selection: PeriodSelection, demoIds: string[], key: object): Promise<void> {
      clear()
      const own = sequence, expected = revision(), request = new AbortController()
      controller = request
      publish({ key, revision: expected, rating: { ...empty(), loading: true }, pulse: { ...empty(), loading: true } })
      const current = () => own === sequence && expected === revision() && !request.signal.aborted
      const rating = Promise.resolve().then(() => read.rating(selection, request.signal)).then(
        data => { if (current()) publish({ ...value, rating: { data, loading: false, error: null } }) },
        (error: unknown) => { if (current()) publish({ ...value, rating: { data: null, loading: false, error } }) },
      )
      const pulse = Promise.resolve().then(() => read.pulse(selection, demoIds, request.signal)).then(
        data => { if (current()) publish({ ...value, pulse: { data, loading: false, error: null } }) },
        (error: unknown) => { if (current()) publish({ ...value, pulse: { data: null, loading: false, error } }) },
      )
      await Promise.all([rating, pulse])
      if (controller === request) controller = undefined
    },
  }
}

export function useCombinedAnalytics(workspace: object, accessKey: string, selection: PeriodSelection, demoIds: string[]) {
  const content = useContentGeneration(), session = sessionRevision(), revision = `${session}|${content}`
  const periodKey = JSON.stringify(selection), peopleKey = JSON.stringify(demoIds)
  const key = useMemo(() => ({ workspace, accessKey, periodKey, peopleKey }), [workspace, accessKey, periodKey, peopleKey])
  const [loader] = useState(() => createCombinedAnalyticsLoader())
  const stored = useSyncExternalStore(loader.subscribe, loader.getSnapshot)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  useEffect(() => {
    const offContent = onContentChange(loader.clear), offSession = onSessionEnded(loader.clear)
    return () => { offContent(); offSession(); loader.clear() }
  }, [loader])
  useEffect(() => {
    void loader.load(JSON.parse(periodKey) as PeriodSelection, JSON.parse(peopleKey) as string[], key)
    return loader.clear
  }, [loader, key, periodKey, peopleKey, revision, attempt])
  const own = stored.key === key && stored.revision === revision
  return {
    rating: own ? stored.rating : { ...empty<RatingRangeDto>(), loading: true },
    pulse: own ? stored.pulse : { ...empty<PulseRangeDto>(), loading: true },
    retry,
  }
}
