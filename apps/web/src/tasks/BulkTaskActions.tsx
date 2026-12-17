import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ATTACHMENT_MAX_BYTES, TASK_RESULT_COMMENT_MAX, TASK_STATUS_LABELS, type TaskDetailsDto, type UserDto } from '@task-manager/shared/model'
import { serverApi, attachmentApi } from '../api/server'
import { ApiRequestError } from '../api/http'
import { errorMessage, FormError } from '../api/errors'
import { useAppActions } from '../appActions'
import { sessionRevision } from '../pwa/session'
import { Attachments } from '../attachments/Attachments'
import { TaskCardDialog } from '../components/TaskCardDialog'
import { ErrorNote } from '../components/ui'
import { BULK_ACTIONS, BULK_ACTION_LABELS, bulkDetailsReason, bulkSubmissionReason, bulkTaskReason, type BulkTaskAction } from './bulkActions'
import type { BulkSelection } from './useBulkSelection'
import './bulkTasks.css'

interface Entry { id: string; title: string; details?: TaskDetailsDto; error?: unknown }
interface DocumentDraft { file: File; uploadId: string }
interface Outcome { id: string; title: string; state: 'success' | 'failure' | 'unknown'; message: string; checked?: boolean }
interface Modal { action: BulkTaskAction; entries: Entry[]; loading: boolean }

export function BulkTaskActions({ bulk, viewer }: { bulk: BulkSelection; viewer: UserDto }) {
  const { keepTasks, reload } = useAppActions()
  const [modal, setModal] = useState<Modal | null>(null)
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [documents, setDocuments] = useState<Record<string, DocumentDraft>>({})
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [outcomes, setOutcomes] = useState<Outcome[]>([])
  const [refreshError, setRefreshError] = useState<unknown>(null)
  const alive = useRef(true), lock = useRef(false), requestId = useRef(0)
  const abort = useRef<AbortController | null>(null)
  const current = useRef({ bulk, viewer })
  current.current = { bulk, viewer }
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; requestId.current++; abort.current?.abort(); current.current.bulk.setBusy(false) }
  }, [])

  const uncertain = new Set(outcomes.filter(row => row.state === 'unknown' && !row.checked).map(row => row.id))
  const candidates = BULK_ACTIONS.filter(action => bulk.selected.some(task => bulkTaskReason(action, task, viewer) === null))
  const reasonsFor = (action: BulkTaskAction) => bulk.selected.flatMap(task => {
    const reason = uncertain.has(task.id) ? 'Сначала проверьте состояние после потери связи.' : bulkTaskReason(action, task, viewer)
    return reason ? [{ id: task.id, title: task.title, reason }] : []
  })

  const primaryAction = candidates.find(action => reasonsFor(action).length === 0)

  function close() { if (lock.current) return; requestId.current++; setModal(null); setTexts({}); setDocuments({}); setFileErrors({}) }
  async function open(action: BulkTaskAction) {
    if (lock.current || !bulk.selected.length || reasonsFor(action).length) return
    const revision = sessionRevision(), context = bulk.context, id = ++requestId.current
    const picked = bulk.selected.map(task => ({ id: task.id, title: task.title }))
    setDocuments({}); setTexts({}); setFileErrors({}); setRefreshError(null)
    setModal({ action, loading: true, entries: picked })
    const entries: Entry[] = []
    for (const task of picked) {
      if (!alive.current || requestId.current !== id || sessionRevision() !== revision || current.current.bulk.context !== context) return
      try { entries.push({ ...task, details: await serverApi.taskDetails(task.id) }) }
      catch (error) { entries.push({ ...task, error }) }
    }
    if (alive.current && requestId.current === id && sessionRevision() === revision && current.current.bulk.context === context) setModal({ action, loading: false, entries })
  }

  function pickFile(taskId: string, file?: File) {
    if (!file || lock.current) return
    const message = file.size === 0 ? 'Выбран пустой файл.' : file.size > ATTACHMENT_MAX_BYTES ? 'Файл превышает допустимый размер.' : null
    setFileErrors(previous => ({ ...previous, [taskId]: message ?? '' }))
    if (!message) setDocuments(previous => ({ ...previous, [taskId]: { file, uploadId: crypto.randomUUID() } }))
  }
  const entryReason = (entry: Entry, action: BulkTaskAction) => !entry.details ? 'Не удалось загрузить актуальные данные задачи.' : bulkDetailsReason(action, entry.details)
  const formReason = (entry: Entry) => modal?.action === 'submit' && entry.details ? bulkSubmissionReason(entry.details, texts[entry.id] ?? '', Boolean(documents[entry.id])) : null
  const invalid = modal?.entries.some(entry => entryReason(entry, modal.action) !== null || formReason(entry) !== null || Boolean(fileErrors[entry.id])) ?? true

  async function perform(event: FormEvent) {
    event.preventDefault()
    if (lock.current || !modal || modal.loading || invalid) return
    lock.current = true; setBusy(true); bulk.setBusy(true); setOutcomes([]); setRefreshError(null)
    const revision = sessionRevision(), context = bulk.context, actorId = viewer.id
    const active = () => alive.current && sessionRevision() === revision && current.current.bulk.context === context && current.current.viewer.id === actorId
    const controller = new AbortController(); abort.current = controller
    const pack = modal.entries.map(entry => ({ ...entry, text: texts[entry.id] ?? '', document: documents[entry.id] }))
    const action = modal.action, results: Outcome[] = []
    try {
      for (const [index, entry] of pack.entries()) {
        if (!active()) break
        setProgress(`Выполняем: ${index + 1} из ${pack.length}`)
        let dispatched = false
        let documentAttached = false
        try {
          if (!current.current.bulk.selection.ids.has(entry.id)) throw new FormError('Задача больше не входит в выбранный список. Выберите её заново.')
          let details = await serverApi.taskDetails(entry.id)
          if (!active()) break
          const blocked = bulkDetailsReason(action, details)
          if (blocked) throw new FormError(blocked)
          if (action === 'accept' && details.currentSubmission?.eventId !== entry.details?.currentSubmission?.eventId) throw new FormError('Результат пересдан. Откройте и проверьте новую сдачу перед принятием.')
          if (action === 'submit') {
            const reason = bulkSubmissionReason(details, entry.text, Boolean(entry.document))
            if (reason) throw new FormError(reason)
            if (entry.document) {
              try { await attachmentApi.upload(entry.id, entry.document.file, { uploadId: entry.document.uploadId, signal: controller.signal }); documentAttached = true }
              catch { throw new FormError('Сдача не запускалась: не удалось подтвердить прикрепление документа. Проверьте файлы задачи перед повтором.') }
              if (!active()) break
              details = await serverApi.taskDetails(entry.id)
              if (!active()) break
              const afterUpload = bulkDetailsReason(action, details) ?? bulkSubmissionReason(details, entry.text)
              if (afterUpload) throw new FormError(afterUpload)
            }
          }
          if (!active()) break
          dispatched = true
          const task = action === 'accept'
            ? await serverApi.reviewTaskResult(entry.id, { action: 'accept', submissionEventId: entry.details!.currentSubmission!.eventId })
            : await serverApi.transition(entry.id, action === 'start' ? { to: 'in_progress' } : { to: 'done', resultComment: entry.text.trim() })
          if (!active()) break
          keepTasks([task]); current.current.bulk.remove([entry.id])
          results.push({ id: entry.id, title: entry.title, state: 'success', message: `Выполнено · ${TASK_STATUS_LABELS[task.status]}` })
        } catch (error) {
          if (!active()) break
          const unknown = dispatched && (!(error instanceof ApiRequestError) || error.status >= 500)
          const message = unknown ? 'Нет подтверждения операции. Проверьте состояние и историю задачи перед повтором.' : errorMessage(error)
          results.push({ id: entry.id, title: entry.title, state: unknown ? 'unknown' : 'failure', message: documentAttached ? `Документ прикреплён. ${!dispatched ? 'Сдача не запускалась. ' : ''}${message}` : message })
          if (error instanceof ApiRequestError && error.status === 401) break
        }
        if (active()) setOutcomes([...results])
      }
      if (active()) {
        setOutcomes([...results]); setModal(null); setTexts({}); setDocuments({}); setFileErrors({})
        try { await reload() } catch (error) { if (active()) setRefreshError(error) }
      }
    } finally {
      lock.current = false; abort.current = null
      if (alive.current) { setBusy(false); setProgress(''); current.current.bulk.setBusy(false) }
    }
  }

  async function refresh() {
    if (lock.current) return
    const revision = sessionRevision(), context = bulk.context
    const active = () => alive.current && sessionRevision() === revision && current.current.bulk.context === context
    setRefreshError(null)
    try {
      await reload()
      for (const row of outcomes.filter(item => item.state === 'unknown')) {
        if (!active()) return
        const fresh = await serverApi.taskDetails(row.id)
        if (!active()) return
        // A fresh state permits a new explicit confirmation; it never proves the original request succeeded.
        setOutcomes(previous => previous.map(item => item.id === row.id ? { ...item, checked: true, message: `Прежняя операция не подтверждена. Текущий статус: ${TASK_STATUS_LABELS[fresh.task.status]}. Проверьте историю перед новым действием.` } : item))
      }
    } catch (error) { if (active()) setRefreshError(error) }
  }

  return <>
    {bulk.selected.length > 0 && <div className="bulk-task-selection-space"><section className="bulk-task-bar" aria-label="Действия с выбранными задачами">
      <div className="bulk-task-count"><strong aria-live="polite">Выбрано: {bulk.selected.length}</strong><button type="button" className="link-button" disabled={busy} onClick={bulk.clear}>Снять выбор</button></div>
      <div className="bulk-task-buttons">{candidates.map(action => <button key={action} type="button" className={action === primaryAction ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'} disabled={busy || reasonsFor(action).length > 0} onClick={() => void open(action)}>{BULK_ACTION_LABELS[action]} · {bulk.selected.length}</button>)}</div>
      {!candidates.length && <p className="bulk-task-reasons">Для выбранных задач нет общего доступного действия. Снимите выбор с несовместимых задач.</p>}
      {candidates.filter(action => reasonsFor(action).length > 0).map(action => <div key={action} className="bulk-task-reasons"><strong>{BULK_ACTION_LABELS[action]} недоступно:</strong>{reasonsFor(action).map(reason => <p key={reason.id}>{reason.title} — {reason.reason}</p>)}</div>)}
    </section></div>}
    {outcomes.length > 0 && <section className="bulk-task-outcomes" aria-live="polite" aria-label="Результат массового действия"><h2>Выполнено: {outcomes.filter(row => row.state === 'success').length} из {outcomes.length}</h2>{outcomes.map(row => <div key={row.id} className={`bulk-task-outcome is-${row.state}`}><strong>{row.title}</strong><p>{row.message}</p></div>)}<button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void refresh()}>Обновить данные</button><ErrorNote error={refreshError} /></section>}
    {modal && <TaskCardDialog title={BULK_ACTION_LABELS[modal.action]} onClose={close} closeDisabled={busy}>
      <form className="form bulk-task-form" onSubmit={event => void perform(event)}>
        <p>Выбрано задач: {modal.entries.length}. {modal.action === 'submit' ? 'Укажите результат отдельно для каждой задачи. Документ можно приложить здесь.' : modal.action === 'accept' ? 'Проверьте показанные результаты перед принятием.' : 'Задачи перейдут в статус «В работе».'}</p>
        {modal.loading ? <p role="status">Загружаем актуальные данные задач…</p> : modal.entries.map(entry => <section key={entry.id} className="bulk-task-entry"><h3>{entry.title}</h3>
          {entry.error != null && <ErrorNote error={entry.error} />}
          {entryReason(entry, modal.action) && <p className="task-card-notice">{entryReason(entry, modal.action)}</p>}
          {entry.details && modal.action === 'submit' && <>
            <label className="field"><span>Комментарий о результате{entry.details.task.requireResultComment ? ' *' : ' (необязательно)'}</span><textarea className="input textarea" rows={3} maxLength={TASK_RESULT_COMMENT_MAX} disabled={busy} aria-label={`Результат: ${entry.title}`} value={texts[entry.id] ?? ''} onChange={event => setTexts(previous => ({ ...previous, [entry.id]: event.target.value }))} /></label>
            <p className="field-hint">{(texts[entry.id] ?? '').trim().length} символов{entry.details.task.requireResultComment ? ' · минимум 10' : ''}</p>
            <p className="bulk-task-route">{!( entry.details.task.reviewRequired ?? (entry.details.task.authorId !== entry.details.task.responsibleId)) ? 'Вы постановщик и ответственный: задача завершится сразу.' : 'Результат будет отправлен постановщику на проверку.'}</p>
            <div className="bulk-task-documents"><strong>Документ{entry.details.task.requiresDocument ? ' *' : ' (необязательно)'}</strong>
              <Attachments taskId={entry.id} context="result" canUpload={false} canDelete={() => false} />
              <label className="bulk-task-file-picker"><span className="btn btn-secondary btn-sm">{documents[entry.id] ? 'Заменить выбранный файл' : 'Прикрепить документ'}</span><input type="file" disabled={busy} aria-label={`Документ: ${entry.title}`} onChange={event => { pickFile(entry.id, event.target.files?.[0]); event.target.value = '' }} /></label>
              {documents[entry.id] && <div className="bulk-task-file"><span>{documents[entry.id]!.file.name}</span><button type="button" className="link-button" disabled={busy} onClick={() => { setDocuments(previous => { const next = { ...previous }; delete next[entry.id]; return next }); setFileErrors(previous => ({ ...previous, [entry.id]: '' })) }}>Убрать</button></div>}
              {fileErrors[entry.id] && <p className="error-note" role="alert">{fileErrors[entry.id]}</p>}
            </div>
            {formReason(entry) && <p className="field-hint">{formReason(entry)}</p>}
          </>}
          {entry.details && modal.action === 'accept' && <><div className="task-card-result-text">{entry.details.task.resultComment || 'В этой задаче комментарий о результате не требовался.'}</div><Attachments taskId={entry.id} context="result" canUpload={false} canDelete={() => false} /></>}
        </section>)}
        {modal.action === 'accept' && <p className="field-hint">Принимается показанная версия каждого результата.</p>}
        {modal.action === 'submit' && <p className="field-hint">Выбранные файлы прикрепятся к соответствующим задачам при отправке.</p>}
        {progress && <p role="status">{progress}</p>}
        <div className="form-actions"><button type="button" className="btn btn-secondary" disabled={busy} onClick={close}>Отмена</button><button type="submit" className="btn btn-primary" disabled={busy || modal.loading || invalid}>{busy ? 'Выполняем…' : `${BULK_ACTION_LABELS[modal.action]} · ${modal.entries.length}`}</button></div>
      </form>
    </TaskCardDialog>}
  </>
}
