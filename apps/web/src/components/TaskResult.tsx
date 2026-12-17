import { useRef, useState, type FormEvent } from 'react'
import { TASK_RESULT_COMMENT_MIN, TASK_RESULT_COMMENT_MAX, type TaskDetailsDto, type UserDto } from '@task-manager/shared/model'
import { serverApi } from '../api'
import { ApiRequestError } from '../api/http'
import { Attachments } from '../attachments/Attachments'
import { findUser, fullName, type Lookup } from '../workspace'
import { TaskCardDialog } from './TaskCardDialog'
import { ErrorNote, Field, formatMoment, useAction } from './ui'

/** A limited history page must never lend an older submitter to the current result. */
export function currentSubmissionEvent(details: TaskDetailsDto) {
  return details.currentSubmission
    ? details.events.find(item => item.id === details.currentSubmission!.eventId)
    : details.events.find(item => item.type === 'task_submitted' && item.at === details.task.lastSubmittedAt)
}

/** A review is bound to the submission shown when its confirmation opens. */
export function TaskResult({ details, lookup, refresh, fileRevision = 0 }: { details: TaskDetailsDto; viewer: UserDto; lookup: Lookup; refresh: () => Promise<void>; fileRevision?: number }) {
  const { task, allowedActions: allowed } = details
  const selfCompleted = !(task.reviewRequired ?? (task.authorId !== task.responsibleId))
  const action = useAction()
  const lock = useRef(false)
  const [modal, setModal] = useState<{ kind: 'submit' | 'accept' | 'return'; eventId?: string } | null>(null)
  const [text, setText] = useState('')
  const openChildren = details.subtasks.filter(child => child.status !== 'done')
  const submission = details.currentSubmission
  const event = currentSubmissionEvent(details)
  const resultAuthor = event?.actorId ? fullName(findUser(lookup, event.actorId)) : null
  const submittedAt = submission?.submittedAt ?? task.lastSubmittedAt
  const needsDocument = task.requiresDocument && task.attachmentCount === 0
  const resultValid = !task.requireResultComment || text.trim().length >= TASK_RESULT_COMMENT_MIN
  const stale = modal?.kind !== 'submit' && modal !== null && modal.eventId !== submission?.eventId
  function open(kind: 'submit' | 'accept' | 'return') { action.clear(); setText(''); setModal({ kind, eventId: submission?.eventId }) }
  async function submit(form: FormEvent) {
    form.preventDefault()
    if (!modal || lock.current || stale) return
    if (modal.kind === 'submit' && (!allowed.complete || !resultValid || needsDocument || openChildren.length)) return
    if (modal.kind === 'accept' && !allowed.acceptResult || modal.kind === 'return' && (!allowed.returnResult || !text.trim())) return
    lock.current = true
    await action.run(async () => {
      try {
        if (modal.kind === 'submit') await serverApi.transition(task.id, { to: 'done', resultComment: text.trim() })
        else if (modal.eventId) await serverApi.reviewTaskResult(task.id, modal.kind === 'accept' ? { action: 'accept', submissionEventId: modal.eventId } : { action: 'return', submissionEventId: modal.eventId, comment: text.trim() })
        else return
        await refresh()
        setModal(null)
        setText('')
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 409) await refresh()
        throw error
      }
    })
    lock.current = false
  }
  return <>
    {(task.status === 'review' || task.status === 'done' && !task.cancelled) && <section className="task-card-result" aria-label="Результат">
      <h2>Результат</h2>
      {submittedAt && <p className="task-card-result-meta">{resultAuthor && `${resultAuthor} · `}{formatMoment(submittedAt)}</p>}
      {task.resultComment ? <div className="task-card-result-text">{task.resultComment}</div> : <p className="muted">В этой задаче комментарий о результате не требовался.</p>}
      <Attachments taskId={task.id} context="result" canUpload={false} canDelete={() => false} userName={id => fullName(findUser(lookup, id))} revision={fileRevision} />
    </section>}
    {allowed.complete && <section className="task-card-action" aria-label="Действия ответственного"><h2>{task.status === 'new' ? 'Задача ожидает принятия' : 'Готовы сдать общий результат?'}</h2><p>{selfCompleted ? 'Это ваша задача. Проверка будет пропущена, задача сразу завершится.' : 'Вы ответственный: сдаёте общий результат за всех исполнителей.'}</p>
      {openChildren.length > 0 && <div className="task-card-notice" data-help="task.subtasks-open">Нельзя завершить задачу: {openChildren.map(child => `«${child.title}»`).join(', ')}. Сначала завершите или отмените подзадачи.</div>}
      {task.status === 'in_progress' && details.currentReturnReason && <section className="task-card-return-reason" aria-label="Последняя причина возврата">
        <h3>Что нужно доработать</h3>
        <p>{details.currentReturnReason}</p>
      </section>}
      <div className="form-actions">{allowed.start && <button type="button" className="btn btn-primary" data-help="task.accept" disabled={action.busy} onClick={() => void action.run(async () => { await serverApi.transition(task.id, { to: 'in_progress' }); await refresh() })}>Принять в работу</button>}<button type="button" className={allowed.start ? 'btn btn-secondary' : 'btn btn-primary'} data-help="task.complete" disabled={openChildren.length > 0 || action.busy} onClick={() => open('submit')}>Завершить</button></div>
      {!modal && <ErrorNote error={action.error} />}
      {needsDocument && <p className="muted" data-help="task.need-document">Для завершения нужен документ. Прикрепите его в окне результата или в блоке «Файлы».</p>}
    </section>}
    {task.status === 'review' && (allowed.acceptResult || allowed.returnResult ? <section className="task-card-action" aria-label="Решение по результату"><h2>Задача ждёт вашего решения</h2><p>{resultAuthor ? `${resultAuthor} сдал общий результат` : 'Общий результат отправлен на проверку'}{submittedAt ? ` ${formatMoment(submittedAt)}` : ''}.</p><div className="form-actions">{allowed.acceptResult && <button type="button" className="btn btn-primary" disabled={!submission} onClick={() => open('accept')}>Принять результат</button>}{allowed.returnResult && <button type="button" className="btn btn-secondary" disabled={!submission} onClick={() => open('return')}>Вернуть в работу</button>}</div>{!submission && <p className="muted">Данные сдачи недоступны. Обновите карточку перед решением.</p>}</section> : <div className="task-card-notice">Результат отправлен на проверку. Решение принимает постановщик или собственник.</div>)}
    {modal && <TaskCardDialog title={modal.kind === 'submit' ? 'Завершить задачу' : modal.kind === 'accept' ? 'Принять результат?' : 'Вернуть в работу'} closeDisabled={action.busy} onClose={() => setModal(null)}><form className="form" onSubmit={submit}>
      {modal.kind === 'submit' ? <><p>{selfCompleted ? 'Задача сразу завершится.' : 'Результат будет отправлен постановщику на проверку.'}</p><Field label={`Комментарий о результате${task.requireResultComment ? ' *' : ' (необязательно)'}`} hint={task.requireResultComment ? 'Минимум 10 символов без пробелов по краям. Файл не заменяет комментарий.' : undefined}><textarea className="input textarea" rows={6} maxLength={TASK_RESULT_COMMENT_MAX} autoFocus value={text} onChange={event => setText(event.target.value)} /></Field><p className="field-hint">{text.trim().length} / {TASK_RESULT_COMMENT_MAX}</p>{task.requiresDocument && <p className={needsDocument ? 'task-card-notice' : 'muted'}>{needsDocument ? 'Нужен документ: приложите файл к задаче.' : '✓ Документ приложен к задаче.'}</p>}<Attachments taskId={task.id} context="submit" revision={fileRevision} canUpload onChanged={() => void refresh()} canDelete={() => false} userName={id => fullName(findUser(lookup, id))} /></> : <><p>{resultAuthor && `${resultAuthor} · `}{submittedAt && formatMoment(submittedAt)}</p>{modal.kind === 'return' ? <Field label="Что нужно доработать *"><textarea className="input textarea" rows={5} maxLength={10000} autoFocus value={text} onChange={event => setText(event.target.value)} /></Field> : <p>Задача будет завершена. Исполнитель получит уведомление о принятии результата.</p>}</>}
      {stale && <p className="task-card-notice" role="alert">Появилась новая сдача результата. Решение по показанной сдаче не применено. Закройте окно и проверьте обновлённый результат.</p>}
      <ErrorNote error={action.error} />
      <div className="form-actions"><button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => setModal(null)}>Отмена</button><button type="submit" className="btn btn-primary" disabled={action.busy || stale || (modal.kind === 'submit' ? !resultValid || needsDocument || openChildren.length > 0 : modal.kind === 'return' ? !text.trim() : !modal.eventId)}>{action.busy ? 'Сохраняем…' : modal.kind === 'submit' ? selfCompleted ? 'Завершить' : 'Отправить на проверку' : modal.kind === 'accept' ? 'Принять результат' : 'Вернуть в работу'}</button></div>
    </form></TaskCardDialog>}
  </>
}
