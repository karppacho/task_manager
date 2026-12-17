import { useState } from 'react'
import { hasRight, isScopeOnlyTaskReader, type HotRequestDto, type Task, type TaskDetailsDto, type UserDto } from '@task-manager/shared/model'
import { apiErrorBody } from '../api/errors'
import { hotRequestApi } from '../api/server'
import { findUser, fullName, visibilityContext, type Lookup } from '../workspace'
import { ErrorNote, Field, movesHotFreely, useAction } from './ui'

/** What a form passes on when the author chose «Попросить» instead of a flag that cannot be set at once. */
export interface AskHot {
  comment: string
}

/**
 * The viewer, who may set «Горит» on this task, is told the responsible's hot task belongs to someone else:
 * they cannot replace it at once (the owner, rights 9 and 11 and the author of both can), but can ask its author.
 */
export function canAskHot(error: unknown, viewer: UserDto | undefined, thisAuthorId: string): boolean {
  const body = apiErrorBody(error)
  if (!viewer || body?.error !== 'hot_limit' || thisAuthorId !== viewer.id) return false
  if (!body.conflictingTaskReadOnly && movesHotFreely(viewer)) return false
  return body.conflictingTaskAuthorId !== undefined && body.conflictingTaskAuthorId !== viewer.id
}

/** Sends the request for a task that was just created; true when it went through. */
export async function askHotFor(taskId: string, ask: AskHot): Promise<boolean> {
  try {
    await hotRequestApi.ask(taskId, ask.comment ? { comment: ask.comment } : {})
    return true
  } catch {
    return false
  }
}

interface AskNoteProps {
  error: unknown
  lookup: Lookup
  /** The responsible of the task that wants the flag. */
  responsibleId: string
  busy?: boolean
  onAsk: (comment: string) => void
}

/** Instead of a bare hot_limit error: «У Иванова уже горит «…» (постановщик — Петров). Попросить Петрова снять флаг?» */
export function HotAskNote({ error, lookup, responsibleId, busy, onAsk }: AskNoteProps) {
  const [comment, setComment] = useState('')
  const body = apiErrorBody(error)
  if (body?.error !== 'hot_limit') return null
  const author = fullName(findUser(lookup, body.conflictingTaskAuthorId ?? ''))
  const responsible = fullName(findUser(lookup, responsibleId))
  const title = body.conflictingTaskTitle ?? (body.conflictingTaskId ? lookup.tasks.get(body.conflictingTaskId)?.title : undefined)
  return (
    <div className="error-note hot-ask" role="alert">
      <p>
        У {responsible} уже горит {title ? `«${title}»` : 'другая задача'} (постановщик — {author}). Попросить {author} снять флаг?
      </p>
      <Field label="Комментарий" hint="Необязательно">
        <input className="input" maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
      </Field>
      <div className="form-actions">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => onAsk(comment.trim())}>
          Попросить
        </button>
      </div>
    </div>
  )
}

interface SectionProps {
  details: TaskDetailsDto
  viewer: UserDto
  lookup: Lookup
  refresh: () => Promise<void>
}

/** The request to answer, on the card of the hot task: a «Помощь» tour about the answer points here, for those who give it (help/tours/task.ts). */
const ANSWER = { anchor: 'task.hot-answer' } as const

/** Open «Горит» requests on a task card: waiting (the asking task) or to answer (the hot one). */
export function HotRequests({ details, viewer, lookup, refresh }: SectionProps) {
  if (details.hotRequests.length === 0) return null
  return (
    <section className="panel-section">
      <h3 className="mono-label">Запрос «Горит»</h3>
      {details.hotRequests.map((request) => (
        <HotRequestItem key={request.id} request={request} task={details.task} viewer={viewer} lookup={lookup} refresh={refresh} />
      ))}
    </section>
  )
}

function HotRequestItem({
  request,
  task,
  viewer,
  lookup,
  refresh,
}: {
  request: HotRequestDto
  task: Task
  viewer: UserDto
  lookup: Lookup
  refresh: () => Promise<void>
}) {
  const action = useAction()
  const [comment, setComment] = useState('')
  const asking = request.taskId === task.id
  const asker = fullName(findUser(lookup, request.requestedBy))

  if (asking) {
    // The card of the task that wants the flag: the answer comes from the author of the hot one.
    const holder = lookup.tasks.get(request.holderTaskId)
    const answerer = holder ? fullName(findUser(lookup, holder.authorId)) : 'постановщика горящей задачи'
    return (
      <div className="due-request hot-request" data-help="task.hot-wait">
        <p>
          Ждём ответа {answerer} по «Горит» (снять флаг с «{holder?.title ?? request.holderTaskTitle}»)
        </p>
        {request.comment && <p className="muted">Комментарий: {request.comment}</p>}
        {request.requestedBy === viewer.id && (
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await hotRequestApi.cancel(request.id)
                  await refresh()
                })
              }
            >
              Отменить запрос
            </button>
          </div>
        )}
        <ErrorNote error={action.error} />
      </div>
    )
  }

  // The card of the hot task: its author, the owner and holders of right 11 (as the owner) answer.
  const other: Task | undefined = lookup.tasks.get(request.taskId)
  const canAnswer = (task.authorId === viewer.id || hasRight(viewer, 'edit_tasks')) &&
    !isScopeOnlyTaskReader(viewer, task, visibilityContext(task, lookup))
  const decide = (approve: boolean) =>
    action.run(async () => {
      const text = comment.trim()
      try {
        await hotRequestApi.decide(request.id, { approve, ...(text ? { comment: text } : {}) })
      } finally {
        // A stale request was closed by the server: show the card as it is now.
        await refresh()
      }
      setComment('')
    })

  return (
    <div className="due-request hot-request" data-help={canAnswer ? ANSWER.anchor : undefined}>
      <p>
        {asker} просит «Горит» для «{other?.title ?? request.taskTitle}»
        {other ? <> (исполнитель {fullName(findUser(lookup, other.responsibleId))})</> : null} — с этой задачи флаг снимется.
      </p>
      {request.comment && <p className="muted">Комментарий: {request.comment}</p>}
      {canAnswer ? (
        <div className="form">
          <Field label="Комментарий к ответу" hint="Необязательно">
            <input className="input" maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <div className="form-actions">
            <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void decide(true)}>
              Уступить
            </button>
            <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => void decide(false)}>
              Оставить мою
            </button>
          </div>
        </div>
      ) : (
        <p className="muted">Ждёт ответа постановщика.</p>
      )}
      <ErrorNote error={action.error} />
    </div>
  )
}
