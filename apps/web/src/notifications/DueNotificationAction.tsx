import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { NotificationDto, TaskDetailsDto } from '@task-manager/shared/model'
import { serverApi } from '../api'
import { ApiRequestError } from '../api/http'
import { useLive } from '../chat'
import { TaskCardDialog } from '../components/TaskCardDialog'
import { ErrorNote } from '../components/ui'
import { formatDay } from '../dates'
import { contentGeneration, taskWasRemoved, useContentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'
import { fullName, type Lookup } from '../workspace'
import { dueDecisionAllowed, exactDueRequest } from './dueAction'

const scopeNow = () => `${sessionRevision()}|${contentGeneration()}`

export function DueNotificationAction({ item, lookup, onChanged }: { item: NotificationDto; lookup: Lookup; onChanged: () => Promise<void> }) {
  const content = useContentGeneration()
  const [details, setDetails] = useState<TaskDetailsDto | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [loading, setLoading] = useState(true)
  const [decision, setDecision] = useState<boolean | null>(null)
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [decisionError, setDecisionError] = useState<unknown>(null)
  const [notice, setNotice] = useState('')
  const serial = useRef(0), active = useRef(true), saving = useRef<object | null>(null)
  const scope = scopeNow()
  const [loadedScope, setLoadedScope] = useState(scope)
  const load = useCallback(async () => {
    if (!item.taskId || !item.dueRequestId) return
    const request = ++serial.current, scope = scopeNow()
    setLoading(true)
    try {
      const result = await serverApi.taskDetails(item.taskId)
      if (!active.current || request !== serial.current || scope !== scopeNow() || taskWasRemoved(item.taskId)) return
      setDetails(result); setLoadedScope(scope); setError(null)
    } catch (reason) { if (active.current && request === serial.current && scope === scopeNow()) setError(reason) }
    finally { if (active.current && request === serial.current && scope === scopeNow()) setLoading(false) }
  }, [item.taskId, item.dueRequestId])
  useEffect(() => {
    active.current = true; saving.current = null; setBusy(false); setLoadedScope(scope); setDetails(null); setError(null); setDecision(null); setNotice(''); void load()
    return () => { active.current = false; serial.current++; saving.current = null }
  }, [load, content, scope])
  useEffect(() => {
    const shown = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  }, [load])
  useLive(event => { if ((event.type === 'task.changed' && event.taskId === item.taskId) || event.type === 'tasks.resync') void load() }, { onReconnect: () => void load() })

  const fresh = loadedScope === scope ? details : null
  const request = fresh ? exactDueRequest(item, fresh) : null
  const canDecide = fresh && dueDecisionAllowed(fresh, false)
  const person = request ? lookup.users.get(request.requestedBy) : undefined
  const date = (day: string, time: string | null) => formatDay(day, lookup.today) + (time ? ' · ' + time : '')
  const dates = request && fresh && <div className="feed-due-dates"><div><small>Текущий срок</small><strong>{date(fresh.task.dueDate, fresh.task.dueTime)}</strong></div><span className="arrow" aria-hidden="true">→</span><div><small>Запрошенный срок</small><strong>{date(request.newDueDate, request.newDueTime)}</strong></div></div>
  const close = () => { if (!saving.current) { setDecision(null); setComment(''); setDecisionError(null) } }
  const begin = (approve: boolean) => { if (!fresh || !request || !dueDecisionAllowed(fresh, approve) || loading || saving.current) return; setComment(''); setDecisionError(null); setDecision(approve) }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (saving.current || loading || error || decision === null || !request || !fresh || !dueDecisionAllowed(fresh, decision) || scope !== scopeNow()) return
    const trimmed = comment.trim()
    if (trimmed.length > 1000) { setDecisionError(new Error('Комментарий — не более 1000 символов.')); return }
    const operation = {}
    saving.current = operation; setBusy(true); setDecisionError(null)
    const exactId = request.id
    try {
      const next = await serverApi.decideDueRequest(exactId, { approve: decision, ...(trimmed ? { comment: trimmed } : {}) })
      if (!active.current || scope !== scopeNow()) return
      serial.current++; setLoading(false); setError(null); setDetails(next); setDecision(null); setNotice(decision ? 'Перенос согласован' : 'Перенос отклонён')
      void onChanged().catch(() => {})
    } catch (reason) {
      if (!active.current || scope !== scopeNow()) return
      if (reason instanceof ApiRequestError && reason.status === 409) {
        setDecision(null); setNotice('По этому запросу уже принято решение'); setDetails(null); await load()
      } else setDecisionError(reason)
    } finally { if (saving.current === operation) { saving.current = null; if (active.current && scope === scopeNow()) setBusy(false) } }
  }

  if (loadedScope !== scope) return <div className="feed-due-request" role="status">Проверяю запрос переноса…</div>
  return <div className="feed-due-request" data-request-id={item.dueRequestId}>
    {loading && <p className="muted" role="status">Проверяю запрос переноса…</p>}
    {error != null && <><ErrorNote error={error} /><button type="button" className="link-button feed-independent" onClick={() => void load()}>Повторить загрузку запроса</button></>}
    {!loading && !error && fresh && !request && <p className="muted">{notice || 'Этот запрос уже не ожидает решения.'}</p>}
    {request && fresh && <>
      <p className="request-caption">Актуальный запрос переноса</p>
      <p><strong>Запросил:</strong> {person ? fullName(person) : 'Участник задачи'}</p>
      <p><strong>Причина переноса</strong><br />{request.reason}</p>
      {dates}
      {canDecide ? <div className="form-actions"><button type="button" className="btn btn-primary btn-sm feed-independent" aria-label="Согласовать перенос" disabled={loading || busy || error != null || !dueDecisionAllowed(fresh, true)} onClick={() => begin(true)}>Согласовать</button><button type="button" className="btn btn-secondary btn-sm feed-independent" aria-label="Отклонить перенос" disabled={loading || busy || error != null} onClick={() => begin(false)}>Отклонить</button></div> : <p className="muted">Ожидает согласования переноса</p>}
    </>}
    {decision !== null && request && fresh && <TaskCardDialog title={decision ? 'Согласовать перенос срока?' : 'Отклонить перенос срока?'} onClose={close} closeDisabled={busy}>
      <form className="due-request-confirm" onSubmit={submit}><p>{fresh.task.title}</p>{dates}<p className="decision-hint">{decision ? 'Срок изменится на запрошенный.' : 'Текущий срок останется прежним.'}</p><label className="field"><span className="field-label">Комментарий · необязательно</span><textarea className="input" maxLength={1000} value={comment} disabled={busy} onChange={event => setComment(event.target.value)} /></label><p className="field-hint">{comment.length}/1000</p><ErrorNote error={decisionError} /><div className="form-actions feed-decision-actions"><button type="button" className="btn btn-secondary" disabled={busy} onClick={close}>Отмена</button><button type="submit" className={`btn ${decision ? 'btn-primary' : 'btn-secondary'}`} disabled={busy || loading}>{busy ? 'Сохраняем…' : decision ? 'Согласовать' : 'Отклонить'}</button></div></form>
    </TaskCardDialog>}
  </div>
}
