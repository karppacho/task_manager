import { responsibleIdsOf } from '@task-manager/shared/model'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  DueChangeRequestInput,
  allowedActions,
  canAssign,
  canCreateSubtask,
  canUploadTaskFiles,
  hasRight,
  openSubtasks,
  type Task,
  type TaskDetailsDto,
  type TaskEvent,
  type TaskEventDto,
  type TransitionInput,
  type UserDto,
} from '@task-manager/shared/model'
import { serverApi } from '../api'
import { acceptanceApi } from '../api/server'
import { PersonLink } from '../people/PersonLink'
import { Attachments } from '../attachments/Attachments'
import { ChatPanel, useLive } from '../chat'
import { FormError } from '../api/errors'
import { formatDay } from '../dates'
import { purgeTaskDrafts, subtaskDraftKey } from '../drafts'
import { findUser, fullName, visibilityContext, type Lookup, type TaskView } from '../workspace'
import { TaskSummary } from './InlineFields'
import { TaskForm, newTaskValues, taskValues, toCreateInput, toUpdateInput, type TaskFormValues } from './TaskForm'
import { askHotFor, HotRequests } from './HotRequests'
import { PingReminder } from './PingReminder'
import { SubtaskList } from './TaskParts'
import { ErrorNote, Field, formatMoment, useAction } from './ui'
import { ApiRequestError } from '../api/http'
import { contentGeneration, invalidateContent, taskWasRemoved, useContentGeneration } from '../personalData'
import { TaskResult } from './TaskResult'
import { TaskCardDialog } from './TaskCardDialog'
import { TaskAttentionEvents } from '../tasks/attention/TaskAttentionEvents'
import { PersonalTaskReminder } from '../reminders/PersonalTaskReminder'
import { TaskProgress } from './TaskProgress'

interface Props {
  onUnavailable: () => void
  view: TaskView
  viewer: UserDto
  lookup: Lookup
  /** Visible subtasks from the workspace. */
  subtasks: Task[]
  /** Reloads the workspace after a change. */
  onChanged: () => Promise<void>
  onOpenTask: (id: string) => void
  /** Opened by a link to the task's files (`?attach=1`): the files block is scrolled to and pointed at. */
  focusFiles?: boolean
  focusDiscussion?: boolean
  removeButton?: React.ReactNode
  fullPage?: boolean
  onOpenParent?: (id: string) => void
  onParentAvailable?: (parent: Task | null) => void
}

interface SectionProps {
  details: TaskDetailsDto
  viewer: UserDto
  lookup: Lookup
  refresh: () => Promise<void>
  onOpenTask: (id: string) => void
  /** Counts the banner's «Отменить задачу» presses; a new value opens the cancel form. */
  cancelRequest?: number
  modern?: boolean
}

/** Real-mode body of the task panel: details from GET /api/tasks/:id and the actions it allows. */
export function LiveTask({ view, viewer, lookup, subtasks, onChanged, onOpenTask, onUnavailable, focusFiles = false, focusDiscussion = false, fullPage = false, removeButton, onOpenParent, onParentAvailable }: Props) {
  const taskId = view.task.id
  const [details, setDetails] = useState<TaskDetailsDto | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const discussionHeading = useRef<HTMLHeadingElement>(null)
  const openDiscussion = useCallback(() => {
    discussionHeading.current?.focus({ preventScroll: true })
    discussionHeading.current?.scrollIntoView({ block: 'start' })
  }, [])
  const detailsReady = details !== null
  useEffect(() => {
    if (!focusDiscussion || !detailsReady) return
    const frame = requestAnimationFrame(openDiscussion)
    return () => cancelAnimationFrame(frame)
  }, [focusDiscussion, detailsReady, openDiscussion])
  const content = useContentGeneration()
  const loading = useRef(0)
  const closed = useRef(false)
  const unavailable = useRef(onUnavailable)
  unavailable.current = onUnavailable

  const load = useCallback(async () => {
    const request = ++loading.current, generation = contentGeneration()
    try {
      const next = await serverApi.taskDetails(taskId)
      if (closed.current || request !== loading.current || generation !== contentGeneration() || taskWasRemoved(taskId)) return
      setDetails(next)
      onParentAvailable?.(next.parent)
      setLoadError(null)
    } catch (error) {
      if (closed.current || request !== loading.current || generation !== contentGeneration()) return
      if (error instanceof ApiRequestError && error.status === 404) { purgeTaskDrafts([taskId], undefined, viewer.id); invalidateContent([taskId]); unavailable.current(); return }
      setLoadError(error)
    }
  }, [taskId, viewer.id, onParentAvailable])

  useEffect(() => {
    closed.current = false
    void load()
    return () => { closed.current = true; loading.current++ }
  }, [load, content])

  const refresh = useCallback(async () => {
    await Promise.all([load(), onChanged()])
  }, [load, onChanged])

  // Someone else changed this task (or a subtask of it): refetch the details and the file list. The task in the workspace is put in
  // place by MainScreen on the same event. A command to load the list again (who takes part in the family changed) may have changed
  // what this person may do here, so the details are read again on it too.
  const [revision, setRevision] = useState(0)
  useLive(
    (event) => {
      if (event.type === 'tasks.resync' || (event.type === 'task.changed' && event.taskId === taskId)) {
        void load()
        setRevision((n) => n + 1)
      }
      if ((event.type === 'message.created' || event.type === 'message.updated' || event.type === 'message.deleted') && event.message.chatKey === taskId) setRevision(n => n + 1)
    },
    { onReconnect: () => { void load(); setRevision(n => n + 1) } },
  )

  // «Увидел»: the responsible opening a task that waits for acceptance. Once per task, errors do not matter.
  const reportedSeen = useRef<string | null>(null)
  const { status, seenAt } = view.task
  const assigned = responsibleIdsOf(view.task).includes(viewer.id)
  useEffect(() => {
    if (!assigned || status !== 'new' || seenAt !== null || reportedSeen.current === taskId) return
    reportedSeen.current = taskId
    acceptanceApi.seen(taskId).then(
      () => void onChanged(),
      () => {},
    )
  }, [taskId, assigned, status, seenAt, viewer.id, onChanged])

  // The decline banner's actions: open an editor in the summary, or the cancel form in the status block.
  const [request, setRequest] = useState<{ kind: 'responsible' | 'due' | 'cancel'; n: number } | null>(null)
  const [sourceMessage, setSourceMessage] = useState<{ id: string; request: number } | null>(null)
  const ask = (kind: 'responsible' | 'due' | 'cancel') => setRequest((r) => ({ kind, n: (r?.n ?? 0) + 1 }))

  // Title, facts and subtasks come from the workspace, so they show before the details arrive.
  const summary = (
    <>
      {details && <DeclineBanner details={details} viewer={viewer} lookup={lookup} onAsk={ask} />}
      <TaskSummary
        view={view}
        viewer={viewer}
        lookup={lookup}
        allowed={details?.allowedActions}
        declinedById={details?.declinedById}
        openResponsibleCandidateIds={details?.openResponsibleCandidateIds}
        refresh={refresh}
        onOpenTask={onOpenTask}
        editRequest={request && request.kind !== 'cancel' ? { field: request.kind, n: request.n } : null}
      />
      {!fullPage && <Subtasks subtasks={subtasks} details={details} viewer={viewer} lookup={lookup} refresh={refresh} onOpenTask={onOpenTask} />}
    </>
  )

  if (!details) {
    return (
      <>
        {fullPage ? <TaskSummary view={view} viewer={viewer} lookup={lookup} onOpenTask={onOpenTask} removeButton={removeButton} fullPage><section className="panel-section">{loadError ? <ErrorNote error={loadError} /> : <p className="muted">Загрузка…</p>}</section></TaskSummary> : summary}
        {!fullPage && <section className="panel-section">{loadError ? <ErrorNote error={loadError} /> : <p className="muted">Загрузка…</p>}</section>}
      </>
    )
  }

  const props: SectionProps = { details, viewer, lookup, refresh, onOpenTask, modern: fullPage, cancelRequest: request?.kind === 'cancel' ? request.n : 0 }
  // Writing in the chat does not make the task editable.
  const canAct = Object.entries(details.allowedActions).some(([key, on]) => on && key !== 'comment')
  const readOnly = !canAct && details.checklist.length === 0 && !details.pendingDueRequest
  const canUpload = canUploadTaskFiles(viewer, details.task, visibilityContext(details.task, lookup))
  const body = (
    <>
      {fullPage && <DeclineBanner details={details} viewer={viewer} lookup={lookup} onAsk={ask} />}
      <TaskResult {...props} fileRevision={revision} />
      <StatusActions {...props} />
      <PingReminder {...props} />
      <PersonalTaskReminder key={`${viewer.id}:${taskId}:${content}`} task={details.task} viewer={viewer} />
      <DueRequest {...props} />
      <HotRequests {...props} />
      {fullPage && <Subtasks subtasks={subtasks} details={details} viewer={viewer} lookup={lookup} refresh={refresh} onOpenTask={onOpenTask} modern />}
      {details.task.id === taskId && !taskWasRemoved(taskId) && (
        <TaskProgress key={`${viewer.id}:${taskId}:${content}`} task={details.task} lookup={lookup} />
      )}
      <Checklist {...props} />
      <Attachments
        taskId={details.task.id}
        canUpload={canUpload}
        canDelete={(file) =>
          canUpload &&
          (file.uploadedBy === viewer.id || details.task.authorId === viewer.id || hasRight(viewer, 'edit_tasks'))
        }
        onChanged={() => void refresh()}
        userName={(id) => fullName(findUser(lookup, id))}
        revision={revision}
        focus={focusFiles}
        context={fullPage ? 'main' : undefined}
        onMessageSource={id => setSourceMessage(previous => ({ id, request: (previous?.request ?? 0) + 1 }))}
      />
      <section className="panel-section">
        <h3 className="mono-label task-discussion-heading" ref={discussionHeading} tabIndex={-1}>Обсуждение</h3>
        <ChatPanel chatKey={details.task.id} readOnly={!details.allowedActions.comment} users={[...lookup.users.values()]} me={viewer} inTask focusMessage={fullPage ? sourceMessage : undefined} />
      </section>
      {readOnly && (
        <section className="panel-section">
          <p className="muted">Только просмотр.</p>
        </section>
      )}
      {!fullPage && <History events={details.events} lookup={lookup} />}
    </>
  )
  return fullPage ? <TaskSummary view={view} viewer={viewer} lookup={lookup} allowed={details.allowedActions} declinedById={details.declinedById} openResponsibleCandidateIds={details.openResponsibleCandidateIds} refresh={refresh} onOpenTask={onOpenTask} editRequest={request && request.kind !== 'cancel' ? { field: request.kind, n: request.n } : null} parent={details.parent} onOpenParent={onOpenParent} removeButton={removeButton} fullPage onDiscussion={openDiscussion} attention={<TaskAttentionEvents taskId={taskId} lookup={lookup} />} history={<History events={details.events} lookup={lookup} modern />}>{body}</TaskSummary> : <>{summary}{body}</>
}

/** The responsible declined the task: what the author sees and may do, what everyone else is told. */
function DeclineBanner({
  details,
  viewer,
  lookup,
  onAsk,
}: {
  details: TaskDetailsDto
  viewer: UserDto
  lookup: Lookup
  onAsk: (kind: 'responsible' | 'due' | 'cancel') => void
}) {
  const { task, allowedActions: allowed } = details
  if (!task.declinedAt || task.status !== 'new') return null
  const responsible = findUser(lookup, details.declinedById ?? task.responsibleId)
  const decides = allowed.edit || allowed.changeDue || allowed.cancel
  return (
    <section className="decline-banner" role="status" data-help="task.decline-banner">
      <p className="decline-banner-title">
        {responsible.id === viewer.id ? 'Вы отказались от задачи' : 'Исполнитель отказался'}
        {task.declineComment ? `: ${task.declineComment}` : ''}
      </p>
      <p className="muted">
        {decides ? (
          'Решите, что дальше: назначьте другого ответственного или измените срок, либо отмените задачу.'
        ) : (
          <>
            Отказ: <PersonLink user={responsible} />, {formatMoment(task.declinedAt)}. Ждём решения постановщика.
          </>
        )}
      </p>
      {decides && (
        <div className="panel-actions" data-help="task.decline-actions">
          {allowed.edit && (
            <button type="button" className="chip chip-accent" onClick={() => onAsk('responsible')}>
              Назначить другого
            </button>
          )}
          {allowed.changeDue && (
            <button type="button" className="chip" onClick={() => onAsk('due')}>
              Изменить срок
            </button>
          )}
          {allowed.cancel && (
            <button type="button" className="chip" onClick={() => onAsk('cancel')}>
              Отменить задачу
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/** The block «Статус» for a tour: of an open task, and of a finished one (where it holds «Вернуть в работу» only). */
const STATUS = { open: { anchor: 'task.status' }, done: { anchor: 'task.status-done' } } as const

type Closing = 'cancel' | 'reopen' | 'decline'

// `max` as in the server's schemas: TransitionInput's comment (shared/schemas.ts), DeclineTaskInput (shared/api.ts).
const CLOSING_TEXT: Record<Closing, { label: string; hint: string; submit: string; max: number }> = {
  cancel: { label: 'Почему задача больше не нужна', hint: 'Комментарий обязателен.', submit: 'Отменить задачу', max: 10000 },
  reopen: { label: 'Что нужно доделать', hint: 'Комментарий обязателен.', submit: 'Вернуть в работу', max: 10000 },
  decline: { label: 'Причина отказа', hint: 'Постановщик увидит её и решит, что делать дальше.', submit: 'Отказаться от задачи', max: 2000 },
}

function StatusActions({ details, lookup, refresh, onOpenTask, cancelRequest = 0, modern = false }: SectionProps) {
  const { task, allowedActions: allowed } = details
  const action = useAction()
  const [closing, setClosing] = useState<Closing | null>(null)
  const [comment, setComment] = useState('')
  const [menu, setMenu] = useState<HTMLElement | null>(null)
  useEffect(() => { if (modern) setMenu(document.getElementById('task-card-secondary-actions')) }, [modern])

  // The decline banner's «Отменить задачу» opens the cancel form here.
  useEffect(() => {
    if (cancelRequest > 0 && allowed.cancel) {
      action.clear()
      setComment('')
      setClosing('cancel')
    }
    // Only a new press (the counter) counts, not changes of `allowed` or `action`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelRequest])

  if (!allowed.start && !allowed.decline && !allowed.cancel && !allowed.reopen) return null

  const transition = (input: TransitionInput) =>
    action.run(async () => {
      await serverApi.transition(task.id, input)
      setClosing(null)
      setComment('')
      await refresh()
    })

  function submitComment(e: FormEvent) {
    e.preventDefault()
    const text = comment.trim()
    if (!text) return
    if (closing === 'decline') {
      void action.run(async () => {
        await acceptanceApi.decline(task.id, { comment: text })
        setClosing(null)
        setComment('')
        await refresh()
      })
      return
    }
    void transition(closing === 'cancel' ? { to: 'done', cancelled: true, comment: text } : { to: 'in_progress', comment: text })
  }

  function ask(kind: Closing) {
    action.clear()
    setComment('')
    setClosing(kind)
  }

  const open = openSubtasks(details.subtasks)

  if (modern) return <>
    {menu && createPortal(<>{allowed.decline && <button type="button" data-help="task.decline" onClick={() => ask('decline')}>Отказаться от задачи</button>}{allowed.cancel && <button type="button" data-help="task.cancel" onClick={() => ask('cancel')}>Отменить задачу</button>}{allowed.reopen && <button type="button" data-help="task.reopen" onClick={() => ask('reopen')}>Вернуть в работу</button>}</>, menu)}
    {closing && <TaskCardDialog title={CLOSING_TEXT[closing].submit} closeDisabled={action.busy} onClose={() => setClosing(null)}><form className="form" onSubmit={submitComment}>{closing === 'cancel' && open.length > 0 && <p>Открытые подзадачи тоже будут отменены.</p>}<Field label={CLOSING_TEXT[closing].label} hint={CLOSING_TEXT[closing].hint}><textarea className="input textarea" rows={4} maxLength={CLOSING_TEXT[closing].max} autoFocus value={comment} onChange={event => setComment(event.target.value)} /></Field><ErrorNote error={action.error} lookup={lookup} onOpenTask={onOpenTask} /><div className="form-actions"><button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => setClosing(null)}>Отмена</button><button type="submit" className="btn btn-primary" disabled={action.busy || !comment.trim()}>{CLOSING_TEXT[closing].submit}</button></div></form></TaskCardDialog>}
  </>

  return (
    <section className="panel-section" data-help={task.status === 'done' ? STATUS.done.anchor : STATUS.open.anchor}>
      <h3 className="mono-label">Статус</h3>
      {/* While a comment form is open its own buttons take over: the chips would duplicate «Вернуть в работу». */}
      {!closing && (
        <div className="panel-actions">
          {allowed.start && (
            <button
              type="button"
              className="chip chip-accent"
              data-help="task.accept"
              disabled={action.busy}
              onClick={() => void transition({ to: 'in_progress' })}
            >
              Взять в работу
            </button>
          )}
          {allowed.decline && (
            <button type="button" className="chip" data-help="task.decline" disabled={action.busy} onClick={() => ask('decline')}>
              Отказаться
            </button>
          )}
          {allowed.cancel && (
            <button type="button" className="chip" data-help="task.cancel" disabled={action.busy} onClick={() => ask('cancel')}>
              Отменить
            </button>
          )}
          {allowed.reopen && (
            <button type="button" className="chip chip-accent" data-help="task.reopen" disabled={action.busy} onClick={() => ask('reopen')}>
              Вернуть в работу
            </button>
          )}
        </div>
      )}
      {closing === 'cancel' && open.length > 0 && <p className="muted">Открытые подзадачи тоже будут отменены.</p>}
      {closing && (
        <form className="form" onSubmit={submitComment}>
          <Field label={CLOSING_TEXT[closing].label} hint={CLOSING_TEXT[closing].hint}>
            <textarea className="input textarea" rows={3} maxLength={CLOSING_TEXT[closing].max} autoFocus value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={action.busy || !comment.trim()}>
              {CLOSING_TEXT[closing].submit}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setClosing(null)}>
              Назад
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error} lookup={lookup} onOpenTask={onOpenTask} />
    </section>
  )
}

/** The request for a later due date, for the one who answers it: a «Помощь» tour about the answer points here. */
const DECIDE_DUE = { anchor: 'task.decide-due' } as const

function DueRequest({ details, lookup, refresh }: SectionProps) {
  const { task, allowedActions: allowed, pendingDueRequest: pending } = details
  const action = useAction()
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState(task.dueDate)
  const [time, setTime] = useState(task.dueTime ?? '')
  const [reason, setReason] = useState('')
  const [comment, setComment] = useState('')

  if (!pending && !allowed.requestDueChange) return null

  function submitRequest(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      if (!reason.trim()) throw new FormError('Напишите причину переноса.')
      const parsed = DueChangeRequestInput.safeParse({ dueDate: date, ...(time ? { dueTime: time } : {}), reason })
      if (!parsed.success) throw new FormError('Проверьте новую дату и время.')
      await serverApi.requestDueChange(task.id, parsed.data)
      setOpen(false)
      setReason('')
      await refresh()
    })
  }

  const decide = (requestId: string, approve: boolean) =>
    action.run(async () => {
      const text = comment.trim()
      await serverApi.decideDueRequest(requestId, { approve, ...(text ? { comment: text } : {}) })
      setComment('')
      await refresh()
    })

  return (
    <section className="panel-section">
      <h3 className="mono-label">Перенос срока</h3>
      {pending ? (
        // The block is lit for a tour about the answer only for those who give it (help/tours/task.ts).
        <div className="due-request" data-help={allowed.decideDueRequest ? DECIDE_DUE.anchor : undefined}>
          <p>
            {fullName(findUser(lookup, pending.requestedBy))} просит перенести срок на{' '}
            <b className="mono-inline">
              {formatDay(pending.newDueDate)}
              {pending.newDueTime ? `, ${pending.newDueTime}` : ''}
            </b>
          </p>
          <p className="muted">Причина: {pending.reason}</p>
          {allowed.decideDueRequest ? (
            <div className="form">
              <Field label="Комментарий" hint="Необязательно">
                <input className="input" maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
              </Field>
              <div className="form-actions">
                <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void decide(pending.id, true)}>
                  Согласовать
                </button>
                <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => void decide(pending.id, false)}>
                  Отказать
                </button>
              </div>
            </div>
          ) : (
            <p className="muted">Ждёт решения постановщика.</p>
          )}
        </div>
      ) : open ? (
        <form className="form" onSubmit={submitRequest} noValidate>
          <div className="field-row">
            <Field label="Новый срок">
              <input className="input" type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Время (МСК)" hint="Необязательно">
              <input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
          </div>
          <Field label="Причина">
            <textarea className="input textarea" rows={2} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={action.busy}>
              Отправить постановщику
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>
              Отмена
            </button>
          </div>
        </form>
      ) : (
        <div className="panel-actions">
          <button type="button" className="chip" data-help="task.request-due" onClick={() => setOpen(true)}>
            Попросить перенос срока
          </button>
        </div>
      )}
      <ErrorNote error={action.error} />
    </section>
  )
}

function Checklist({ details, viewer, lookup, refresh, modern = false }: SectionProps) {
  const { task, checklist, allowedActions: allowed } = details
  const action = useAction()
  const [text, setText] = useState('')
  const [adding, setAdding] = useState(false)
  // The item being renamed and its draft.
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)

  // The contract has no checklist flag: whoever drives an open task (manageCoexecutors) keeps its checklist.
  const editable = allowed.manageCoexecutors
  const showEdit = editable || modern && (task.status === 'review' || task.status === 'done') && allowedActions(viewer, { ...task, status: 'in_progress' }, visibilityContext(task, lookup)).manageCoexecutors
  if (checklist.length === 0 && !showEdit) return null

  const items = [...checklist].sort((a, b) => a.sort - b.sort)
  const done = items.filter((item) => item.done).length

  function add(e: FormEvent) {
    e.preventDefault()
    const value = text.trim()
    if (!value) return
    void action.run(async () => {
      await serverApi.addChecklistItem(task.id, { text: value })
      setText('')
      setAdding(false)
      await refresh()
    })
  }

  function rename(e: FormEvent) {
    e.preventDefault()
    if (!editing) return
    const { id } = editing
    const value = editing.text.trim()
    if (!value) return
    if (value === items.find((item) => item.id === id)?.text) return setEditing(null)
    void action.run(async () => {
      await serverApi.updateChecklistItem(id, { text: value })
      setEditing(null)
      await refresh()
    })
  }

  return (
    <section className="panel-section" data-help="task.checklist">
      <div className="task-card-section-heading"><h3 className="mono-label">
        Чек-лист{' '}
        <span className="mono muted">
          {done}/{items.length}
        </span>
      </h3>{modern && showEdit && <button type="button" className="link-button" disabled={!editable} aria-describedby={!editable ? 'task-card-freeze-reason' : undefined} onClick={() => setAdding(true)}>+ Добавить пункт</button>}</div>
      {items.length > 0 && (
        <ul className="checklist">
          {items.map((item) =>
            editing?.id === item.id ? (
              <li key={item.id}>
                {/* Esc cancels the rename without closing the task panel. */}
                <form
                  className="inline-form checklist-edit"
                  noValidate
                  onSubmit={rename}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape') return
                    e.preventDefault()
                    e.stopPropagation()
                    setEditing(null)
                  }}
                >
                  <input
                    className="input"
                    aria-label="Пункт чек-листа"
                    maxLength={500}
                    autoFocus
                    value={editing.text}
                    onChange={(e) => setEditing({ id: item.id, text: e.target.value })}
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy || !editing.text.trim()}>
                    Сохранить
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(null)}>
                    Отмена
                  </button>
                </form>
              </li>
            ) : modern ? (
              <li key={item.id} className="task-card-check-line"><input id={`check-${item.id}`} type="checkbox" checked={item.done} disabled={!editable || action.busy} onChange={() => void action.run(async () => { await serverApi.updateChecklistItem(item.id, { done: !item.done }); await refresh() })} /><span><label htmlFor={`check-${item.id}`} className={item.done ? 'is-done' : undefined}>{item.text}</label>{showEdit && <button type="button" className="icon-button icon-button-edit" aria-label={`Переименовать пункт «${item.text}»`} disabled={!editable || action.busy} aria-describedby={!editable ? 'task-card-freeze-reason' : undefined} onClick={() => setEditing({ id: item.id, text: item.text })}>✎</button>}{editable && <button type="button" className="icon-button" aria-label={`Удалить пункт «${item.text}»`} disabled={action.busy} onClick={() => void action.run(async () => { await serverApi.deleteChecklistItem(item.id); await refresh() })}>×</button>}</span></li>
            ) : (
              <li key={item.id}>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={item.done}
                    disabled={!editable || action.busy}
                    onChange={() =>
                      void action.run(async () => {
                        await serverApi.updateChecklistItem(item.id, { done: !item.done })
                        await refresh()
                      })
                    }
                  />
                  <span className={item.done ? 'is-done' : undefined}>{item.text}</span>
                </label>
                {editable && (
                  <span className="checklist-actions">
                    {/* Beside the text, not on it: a tap on the text toggles the box. */}
                    <button
                      type="button"
                      className="icon-button icon-button-edit"
                      aria-label={`Переименовать пункт «${item.text}»`}
                      disabled={action.busy}
                      onClick={() => setEditing({ id: item.id, text: item.text })}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Удалить пункт «${item.text}»`}
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await serverApi.deleteChecklistItem(item.id)
                          await refresh()
                        })
                      }
                    >
                      ✕
                    </button>
                  </span>
                )}
              </li>
            ),
          )}
        </ul>
      )}
      {editable && !modern && (
        <form className="inline-form" data-help="task.checklist-add" onSubmit={add}>
          <input className="input" placeholder="Новый пункт" maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="btn btn-secondary" disabled={action.busy || !text.trim()}>
            Добавить
          </button>
        </form>
      )}
      {modern && adding && <TaskCardDialog title="Добавить пункт чек-листа" onClose={() => setAdding(false)}><form className="form" onSubmit={add}><Field label="Текст пункта"><input className="input" maxLength={500} autoFocus value={text} onChange={event => setText(event.target.value)} /></Field><ErrorNote error={action.error} /><div className="form-actions"><button type="submit" className="btn btn-primary" disabled={action.busy || !text.trim()}>Добавить</button><button type="button" className="btn btn-secondary" onClick={() => setAdding(false)}>Отмена</button></div></form></TaskCardDialog>}
      <ErrorNote error={action.error} />
    </section>
  )
}

type SubtasksProps = Omit<SectionProps, 'details'> & { details: TaskDetailsDto | null; subtasks: Task[] }

/** The list, then «Добавить подзадачу» for whoever drives the task. */
function Subtasks({ subtasks, details, viewer, lookup, refresh, onOpenTask, modern = false }: SubtasksProps) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Task | null>(null)
  const canAdd = details?.allowedActions.addSubtask ?? false
  const openActions = details ? allowedActions(viewer, { ...details.task, status: 'in_progress' }, visibilityContext(details.task, lookup)) : null
  const showAdd = canAdd || modern && !!openActions?.addSubtask
  if (subtasks.length === 0 && !showAdd) return null

  const done = subtasks.filter((s) => s.status === 'done').length

  async function create(values: TaskFormValues) {
    if (!details) return
    const created = await serverApi.createTask(toCreateInput(values, details.task.id))
    if (values.askHot) await askHotFor(created.id, values.askHot)
    setOpen(false)
    await refresh()
  }

  return (
    <section className="panel-section" data-help="task.subtasks">
      <div className="task-card-section-heading"><h3 className="mono-label">
        Подзадачи{' '}
        {subtasks.length > 0 && (
          <span className="mono muted">
            {done}/{subtasks.length}
          </span>
        )}
      </h3>{modern && showAdd && <button type="button" className="link-button" disabled={!canAdd} aria-describedby={!canAdd ? 'task-card-freeze-reason' : undefined} onClick={() => setOpen(true)}>+ Добавить подзадачу</button>}</div>
      {subtasks.length > 0 && <SubtaskList subtasks={subtasks} lookup={lookup} onOpenTask={onOpenTask} modern={modern} onEdit={modern && openActions?.edit ? setEditing : undefined} editDisabled={!details?.allowedActions.edit} canEdit={task => allowedActions(viewer, { ...task, status: 'in_progress' }, visibilityContext(task, lookup)).edit} />}
      {modern && editing && <TaskCardDialog title="Изменить подзадачу" onClose={() => setEditing(null)}><TaskForm initial={taskValues(editing)} editing lookup={lookup} canAssign={user => canAssign(viewer, user.id, lookup.org)} allowHot viewer={viewer} isSubtask submitLabel="Сохранить" onCancel={() => setEditing(null)} onOpenTask={onOpenTask} onSubmit={async values => { await serverApi.updateTask(editing.id, { ...toUpdateInput(taskValues(editing), values), expectedUpdatedAt: editing.updatedAt, ...(values.replaceHot ? { replaceHot: true as const } : {}) }); if (values.coexecutorIds.join() !== editing.coexecutorIds.join()) await serverApi.setCoexecutors(editing.id, { userIds: values.coexecutorIds }); if (values.askHot) await askHotFor(editing.id, values.askHot); setEditing(null); await refresh() }} /></TaskCardDialog>}
      {modern && open && details && <TaskCardDialog title="Добавить подзадачу" onClose={() => setOpen(false)}><TaskForm initial={{ ...newTaskValues(viewer.id), divisionScope: details.task.divisionScope, divisionId: details.task.divisionId }} draftKey={subtaskDraftKey(viewer.id, details.task.id)} lookup={lookup} canAssign={user => canCreateSubtask(viewer, details.task, user.id, lookup.org)} allowHot isSubtask parentTask={details.task} viewer={viewer} submitLabel="Создать подзадачу" onSubmit={create} onCancel={() => setOpen(false)} onOpenTask={onOpenTask} /></TaskCardDialog>}
      {details && canAdd && open && !modern && (
        <TaskForm
          initial={{ ...newTaskValues(viewer.id), divisionScope: details.task.divisionScope, divisionId: details.task.divisionId }}
          draftKey={subtaskDraftKey(viewer.id, details.task.id)}
          lookup={lookup}
          canAssign={(user) => canCreateSubtask(viewer, details.task, user.id, lookup.org)}
          allowHot
          isSubtask
          parentTask={details.task}
          viewer={viewer}
          submitLabel="Создать подзадачу"
          onSubmit={create}
          onCancel={() => setOpen(false)}
          onOpenTask={onOpenTask}
        />
      )}
      {canAdd && !open && !modern && (
        <div className="panel-actions">
          <button type="button" className="chip" data-help="task.add-subtask" onClick={() => setOpen(true)}>
            + Добавить подзадачу
          </button>
        </div>
      )}
    </section>
  )
}

// Record over TaskEvent: a new event type in the shared model fails typecheck until it gets a label here.
const EVENT_LABELS: Record<TaskEvent, string> = {
  task_commented: 'Комментарий в обсуждении',
  task_submitted: 'сдал(а) результат',
  task_returned: 'вернул(а) результат в работу',
  observers_changed: 'изменил(а) наблюдателей',
  task_created: 'Задача создана',
  task_started: 'взял(а) в работу',
  task_completed: 'завершил(а)',
  task_cancelled: 'отменил(а)',
  task_reopened: 'вернул(а) в работу',
  due_changed: 'изменил(а) срок',
  due_change_requested: 'попросил(а) перенос срока',
  due_change_decided: 'ответил(а) на запрос переноса',
  due_reminder: 'напоминание о сроке',
  hot_set: 'Приоритет «Горит»',
  task_overdue: 'срок прошёл',
  task_declined: 'отказ от задачи',
  task_pinged: 'Напоминание исполнителю',
  task_updated: 'изменил(а) задачу',
  coexecutors_changed: 'изменил(а) соисполнителей',
  checklist_item_added: 'добавил(а) пункт чек-листа',
  checklist_item_updated: 'изменил(а) пункт чек-листа',
  checklist_item_removed: 'удалил(а) пункт чек-листа',
}

// Written by the server for the «Горит» requests; the shared event list does not know them.
const LABEL_FIRST_EVENTS = new Set(['task_created', 'hot_set', 'task_pinged'])

const HOT_REQUEST_LABELS: Record<string, string> = {
  hot_requested: 'попросил(а) «Горит»',
  hot_request_decided: 'ответил(а) на запрос «Горит»',
  hot_request_cancelled: 'запрос «Горит» закрыт',
}

// Written by the server when completing a task ticks its open checklist items.
const CHECKLIST_DONE_EVENT = 'checklist_items_done'

// Events whose payload.comment is what the person wrote with the action: accepting, finishing, returning,
// cancelling, declining, the answers to a due or «Горит» request and the «Горит» request itself.
const COMMENTED_EVENTS = new Set([
  'task_started',
  'task_completed',
  'task_reopened',
  'task_cancelled',
  'task_declined',
  'task_returned',
  'due_change_decided',
  'hot_requested',
  'hot_request_decided',
])

/** The comment of the action, or the reason of a due request; null when there is none. */
export function eventNote(event: TaskEventDto): string | null {
  const value = event.type === 'task_submitted' ? event.payload.resultComment : event.type === 'due_change_requested' ? event.payload.reason : COMMENTED_EVENTS.has(event.type) ? event.payload.comment : null
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** What the person did; checklist text/marks stay distinct, attached and removed files keep their names. */
export function eventLabel(event: TaskEventDto): string {
  if (event.type === 'task_updated') {
    const context = (event.payload.changes as { divisionContext?: { from?: { label?: string }; to?: { label?: string } } } | undefined)?.divisionContext
    if (context) return `изменил(а) подразделение задачи: ${context.from?.label ?? 'Не указано'} → ${context.to?.label ?? 'Не указано'}`
  }
  if (event.type === 'checklist_item_updated') {
    const changes = event.payload.changes as { text?: { from?: unknown; to?: unknown }; done?: { to?: unknown } } | null | undefined
    const text = changes?.text
    const done = changes?.done?.to
    if (typeof text?.to === 'string' && text.to.trim() !== '') {
      const before = typeof text.from === 'string' && text.from.trim() !== '' ? `«${text.from}»` : '(прежний текст неизвестен)'
      const mark = done === true ? '; отметил(а) пункт' : done === false ? '; снял(а) отметку' : ''
      return `переименовал(а) пункт чек-листа: ${before} → «${text.to}»${mark}`
    }
    if (done === true) return 'отметил(а) пункт чек-листа'
    if (done === false) return 'снял(а) отметку с пункта чек-листа'
    return 'изменил(а) пункт чек-листа'
  }
  // Written by the server for every task file (the app's upload, attach_file of ChatGPT); not in the shared event list.
  if (event.type === 'attachment_added' || event.type === 'attachment_removed') {
    const { fileName } = event.payload
    const action = event.type === 'attachment_added' ? 'приложил(а)' : 'удалил(а)'
    return typeof fileName === 'string' && fileName ? `${action} файл «${fileName}»` : `${action} файл`
  }
  if (event.type === CHECKLIST_DONE_EVENT) {
    const { count } = event.payload
    return `отметил(а) открытые пункты чек-листа выполненными при завершении задачи${typeof count === 'number' ? ` (${count})` : ''}`
  }
  const parent = closedWithParent(event)
  if (parent) return `${event.type === 'task_cancelled' ? 'отменена' : 'завершена'} вместе с основной задачей «${parent}»`
  return EVENT_LABELS[event.type as TaskEvent] ?? HOT_REQUEST_LABELS[event.type] ?? event.type
}

/** The title of the parent task when a subtask was completed or cancelled together with it. */
function closedWithParent(event: TaskEventDto): string | null {
  if (event.type !== 'task_completed' && event.type !== 'task_cancelled') return null
  const title = (event.payload.byParent as { title?: unknown } | undefined)?.title
  return typeof title === 'string' && title ? title : null
}

/** The AI assistant the action went through («Claude», «ChatGPT», «нейросеть»); null for the app. */
const eventVia = (event: TaskEventDto): string | null =>
  typeof event.payload.via === 'string' && event.payload.via.trim() !== '' ? event.payload.via.trim() : null

function History({ events, lookup, modern = false }: { events: TaskEventDto[]; lookup: Lookup; modern?: boolean }) {
  if (events.length === 0) return null
  const latest = [...events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10)
  return (
    <section className="panel-section" data-help="task.history">
      <h3 className="mono-label">История</h3>
      <ul className="history">
        {latest.map((event) => {
          const via = eventVia(event)
          const note = eventNote(event)
          return (
            <li key={event.id}>
              <span className="mono muted">{formatMoment(event.at)}</span>
              <span>
                {LABEL_FIRST_EVENTS.has(event.type) ? <>
                  {eventLabel(event)}{event.actorId && <> · {fullName(findUser(lookup, event.actorId))}</>}
                </> : <> {event.actorId ? `${fullName(findUser(lookup, event.actorId))}${closedWithParent(event) ? ': ' : ' '}` : 'Система: '}
                {eventLabel(event)}</>}
                {via && <span className="muted"> через {via}</span>}
              </span>
              {note && (modern && (event.type === 'task_submitted' || event.type === 'task_returned') ? <details><summary>{event.type === 'task_submitted' ? 'Результат сдачи' : 'Что нужно доработать'}</summary><p className="history-note">{note}</p></details> : <span className="history-note">{note}</span>)}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
