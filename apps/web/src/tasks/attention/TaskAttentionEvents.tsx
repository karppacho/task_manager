import { useEffect, useRef, useState } from 'react'
import type { Lookup } from '../../workspace'
import { contentGeneration, useContentGeneration } from '../../personalData'
import { ErrorNote } from '../../components/ui'
import { attentionSource } from './source'
import { attentionScope, useTaskAttention } from './context'
import { AttentionSnapshot } from './model'
import { AttentionEventText } from './AttentionReason'
import { attentionRowVisible } from './visibility'
import { AttentionRequests } from './requests'

/** A page is a snapshot, not an instruction to read it. Only fully displayed event rows enter an ack. */
export function TaskAttentionEvents({ taskId, lookup }: { taskId: string; lookup: Lookup }) {
  const content = useContentGeneration()
  const attention = useTaskAttention()
  const [snapshot, setSnapshot] = useState(() => new AttentionSnapshot())
  const [revision, setRevision] = useState(0)
  const [cursor, setCursor] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [ackError, setAckError] = useState<unknown>(null)
  const [ackBusy, setAckBusy] = useState(false)
  const root = useRef<HTMLElement>(null)
  const scope = attentionScope()
  const [snapshotScope, setSnapshotScope] = useState(scope)
  const live = useRef({ taskId, scope, alive: true })
  const requests = useRef(new AttentionRequests()).current
  live.current.taskId = taskId; live.current.scope = scope
  const refresh = attention.refresh

  useEffect(() => {
    live.current.alive = true
    requests.reset(); setBusy(false); setAckBusy(false)
    const batch = new AttentionSnapshot()
    setSnapshot(batch); setSnapshotScope(scope); setLoaded(false); setCursor(null); setError(null); setAckError(null)
    let cancelled = false
    const operation = requests.begin('page')!
    attentionSource.page(taskId).then(page => {
      if (cancelled || scope !== attentionScope() || !requests.owns(operation)) return
      requests.pageSucceeded(operation)
      batch.add(page.items); setRevision(value => value + 1); setCursor(page.nextCursor); setLoaded(true)
    }, reason => { if (!cancelled && scope === attentionScope() && requests.owns(operation)) { requests.failPage(operation); setError(reason); setLoaded(true) } }).finally(() => requests.finish(operation))
    return () => { cancelled = true; live.current.alive = false; requests.reset() }
  }, [taskId, content, scope, requests])

  const current = () => live.current.alive && live.current.taskId === taskId && scope === attentionScope()
  async function acknowledge() {
    if (!current()) return
    const operation = requests.begin('ack')
    if (!operation) return
    const ids = snapshot.begin()
    if (!ids.length) { requests.finish(operation); return }
    setAckBusy(true); setAckError(null)
    try {
      await attentionSource.ack(ids)
      if (!current() || !requests.owns(operation)) return
      snapshot.finish(ids, true)
      void refresh()
    } catch (reason) {
      if (!current() || !requests.owns(operation)) return
      snapshot.finish(ids, false); setAckError(reason)
    } finally {
      if (requests.finish(operation) && current()) setAckBusy(false)
    }
  }

  useEffect(() => {
    if (!loaded || !root.current || error) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const mark = () => {
      if (!current()) return
      for (const node of root.current?.querySelectorAll<HTMLElement>('[data-attention-event]') ?? []) {
        if (attentionRowVisible(node)) snapshot.show(node.dataset.attentionEvent!)
      }
      // A failed request waits for explicit retry, rather than spinning while offline.
      if (!ackError) void acknowledge()
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(mark, 250) }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(schedule, { threshold: 1 })
    root.current.querySelectorAll('[data-attention-event]').forEach(node => observer?.observe(node))
    const interval = setInterval(schedule, 1000) // Also notices a covering layer closing without a viewport scroll.
    document.addEventListener('scroll', schedule, true); document.addEventListener('visibilitychange', schedule); window.addEventListener('resize', schedule)
    schedule()
    return () => { observer?.disconnect(); clearInterval(interval); clearTimeout(timer); document.removeEventListener('scroll', schedule, true); document.removeEventListener('visibilitychange', schedule); window.removeEventListener('resize', schedule) }
    // Each closure owns this exact page and scope, never the summary's newly arriving event IDs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, revision, loaded, scope, error, ackError])

  async function load(before?: string) {
    if (!current()) return
    const operation = requests.begin('page', before)
    if (!operation) return
    setBusy(true); setError(null)
    const generation = contentGeneration()
    try {
      const page = await attentionSource.page(taskId, before)
      if (!current() || generation !== contentGeneration() || !requests.owns(operation)) return
      requests.pageSucceeded(operation)
      snapshot.add(page.items); setCursor(page.nextCursor); setLoaded(true); setRevision(value => value + 1)
    } catch (reason) { if (current() && requests.owns(operation)) { requests.failPage(operation); setError(reason) } }
    finally { if (requests.finish(operation) && current()) setBusy(false) }
  }

  if (scope !== snapshotScope) return null
  const events = [...snapshot.events.values()]
  const latest = attention.tasks.get(taskId)?.latest
  const hasNew = loaded && latest && !snapshot.events.has(latest.id)
  if (loaded && !events.length && !error && !hasNew) return null
  return <section ref={root} className="task-attention-events" aria-label="Новые события задачи">
    <h2>Новые события</h2>
    {!loaded && <p className="muted" role="status">Загрузка событий…</p>}
    <ul>{events.map(event => <li key={event.id} data-attention-event={event.id}><span className="attention-dot" aria-hidden="true" /><span className="attention-copy"><AttentionEventText event={event} lookup={lookup} /></span></li>)}</ul>
    {error != null && <><ErrorNote error={error} /><button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void load(requests.retryBefore())}>Повторить загрузку событий</button></>}
    {ackError != null && <><p className="muted">Просмотр пока не сохранён.</p><ErrorNote error={ackError} /><button type="button" className="btn btn-secondary btn-sm" disabled={ackBusy} onClick={() => void acknowledge()}>Повторить подтверждение просмотра</button></>}
    {hasNew && <p className="attention-arrival">Появились новые события. <button type="button" className="link-button" disabled={busy} onClick={() => void load()}>Показать новые события</button></p>}
    {cursor && <button type="button" className="link-button" disabled={busy} onClick={() => void load(cursor)}>Показать ещё события</button>}
  </section>
}
