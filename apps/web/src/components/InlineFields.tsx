import { responsibleIdsOf } from '@task-manager/shared/model'
import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  PRIORITIES,
  PRIORITY_LABELS,
  canAssign,
  allowedActions as actionsForTask,
  type AllowedActions,
  type Priority,
  type Task,
  type UserDto,
} from '@task-manager/shared/model'
import { serverApi } from '../api'
import { hotRequestApi } from '../api/server'
import { FormError } from '../api/errors'
import { formatDay, formatDue, moscowDay } from '../dates'
import { PersonLink } from '../people/PersonLink'
import { byName, fullName, visibilityContext, type Lookup, type TaskView } from '../workspace'
import { taskValues, toUpdateInput, type TaskFormValues } from './TaskForm'
import { PeoplePicker } from './PeoplePicker'
import { canAskHot, HotAskNote } from './HotRequests'
import { canReplaceHot, ErrorNote, useAction } from './ui'
import { TaskDivisionField } from '../structure/DivisionFields'
import { taskDivisionLabel } from '../structure/model'
import { Avatar, PriorityTag, StatusTag } from './TaskParts'
import { TaskCardDialog } from './TaskCardDialog'
import { TaskObservers } from './TaskObservers'
import { ResponsibleEditor } from './ResponsibleEditor'

interface Props {
  view: TaskView
  viewer: UserDto
  lookup: Lookup
  /** From GET /api/tasks/:id; absent (demo, still loading) means read-only. */
  allowed?: AllowedActions
  declinedById?: string | null
  openResponsibleCandidateIds?: string[]
  /** Reloads the task and the workspace after a save. */
  refresh?: () => Promise<void>
  onOpenTask: (id: string) => void
  /** Opens a field editor; a new `n` is a new request. */
  editRequest?: { field: 'responsible' | 'due'; n: number } | null
  removeButton?: ReactNode
  fullPage?: boolean
  children?: ReactNode
  attention?: ReactNode
  history?: ReactNode
  onDiscussion?: () => void
  parent?: Task | null
  onOpenParent?: (id: string) => void
}

type FieldKey = 'title' | 'description' | 'responsible' | 'coexecutors' | 'due' | 'priority' | 'division' | 'requirements'

/**
 * The places a «Помощь» tour points at (help/tours/task.ts): a row that has a pencil carries the anchor of its field, and only
 * then — so a tour can tell that this person may change the field (without a pencil the step is left out).
 */
const PENCIL = {
  title: { anchor: 'task.edit-title' },
  responsible: { anchor: 'task.edit-responsible' },
  coexecutors: { anchor: 'task.edit-coexecutors' },
  due: { anchor: 'task.edit-due' },
  priority: { anchor: 'task.edit-priority' },
} as const

/** The due date of the card for a tour: of an open task, and of a finished one (it has no request for a later date to speak of). */
const DUE = { open: { anchor: 'task.due' }, done: { anchor: 'task.due-done' } } as const

/** Title, description and facts of the task panel; each field the viewer may change opens in place. */
export function TaskSummary({ view, viewer, lookup, allowed, declinedById, openResponsibleCandidateIds, refresh, onOpenTask, editRequest, fullPage = false, removeButton, children, attention, history, onDiscussion, parent, onOpenParent = onOpenTask }: Props) {
  const { task } = view
  const [editing, setEditing] = useState<FieldKey | null>(null)
  const documentAction = useAction()
  const propertiesHeading = useRef<HTMLHeadingElement>(null)
  const historyRegion = useRef<HTMLDivElement>(null)
  const jumpTo = (target: HTMLElement | null) => {
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'start' })
  }

  // The decline banner asks for a field to open («Назначить другого», «Изменить срок»).
  useEffect(() => {
    if (!editRequest) return
    const allowedHere = editRequest.field === 'responsible' ? allowed?.edit : allowed?.changeDue
    if (allowedHere) setEditing(editRequest.field)
    // Only a new request (its counter) opens a field; later changes of `allowed` must not reopen it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editRequest?.n])

  const before = taskValues(task)
  async function update(changes: Partial<TaskFormValues>, replaceHot = false) {
    const after = { ...before, ...changes }
    const patch = toUpdateInput(before, after)
    if (Object.keys(patch).length > 0) await serverApi.updateTask(task.id, replaceHot ? { ...patch, replaceHot: true } : patch)
    if (!sameIds(before.coexecutorIds, after.coexecutorIds)) {
      await serverApi.setCoexecutors(task.id, { userIds: after.coexecutorIds })
    }
    await refresh?.()
    setEditing(null)
  }

  const editor = { task, lookup, viewer, declinedById, openResponsibleCandidateIds, onOpenTask, update, onCancel: () => setEditing(null) }
  // One field at a time: the pencils hide while an editor is open.
  const start = (key: FieldKey, can: boolean | undefined) => (can && editing === null ? () => setEditing(key) : undefined)
  const responsiblePosition = view.responsible.positionId ? lookup.positions.get(view.responsible.positionId)?.name : null
  const editTitle = start('title', allowed?.edit)
  const editResponsible = start('responsible', allowed?.edit)
  const editCoexecutors = start('coexecutors', allowed?.manageCoexecutors)
  const editDue = start('due', allowed?.changeDue)
  // Right 9 alone sets «Горит» (setHot) without changing the other levels (setPriority): the pencil is theirs too.
  const editPriority = start('priority', allowed?.setPriority || allowed?.setHot)

  if (fullPage) {
    const frozen = task.status === 'review' || task.status === 'done'
    const editableWhenOpen = frozen ? actionsForTask(viewer, { ...task, status: 'in_progress' }, visibilityContext(task, lookup)) : allowed
    const labels: Record<FieldKey, string> = { title: 'Изменить название', description: 'Изменить описание', responsible: 'Ответственные', coexecutors: 'Изменить соисполнителей', due: 'Изменить срок', priority: 'Изменить приоритет', division: 'Изменить подразделение задачи', requirements: 'Изменить задачу' }
    const editors: Record<FieldKey, ReactNode> = {
      title: <TitleEditor {...editor} />, description: <DescriptionEditor {...editor} />,
      responsible: <ResponsibleEditor {...editor} refresh={refresh} />, coexecutors: <CoexecutorsEditor {...editor} />,
      due: <DueEditor {...editor} />, priority: <PriorityEditor {...editor} allowHot={allowed?.setHot ?? false} allowSet={allowed?.setPriority ?? false} />,
      division: <DivisionEditor {...editor} />,
      requirements: <RequirementsEditor {...editor} />,
    }
    const person = (user: UserDto) => <div className="task-card-person" key={user.id}><Avatar user={user} /><PersonLink user={user} /></div>
    const property = (label: string, value: ReactNode, onEdit?: () => void, wide = false, help?: string, disabled = false) => <div className={`task-card-property${wide ? ' is-wide' : ''}`} data-help={help}><div className="task-card-property-label"><span>{label}</span>{(onEdit || disabled) && <button type="button" className="link-button" aria-label={`Изменить: ${label}`} disabled={disabled} aria-describedby={disabled ? 'task-card-freeze-reason' : undefined} onClick={onEdit}>Изменить</button>}</div><div className="task-card-property-value">{value}</div></div>
    return <div className="task-card-grid">
      <article className={`task-card-main ${task.priority === 'hot' && task.status === 'done' ? 'priority-inactive' : `priority-${task.priority}`}`}>
        <header className="task-card-heading">
          <p className="task-card-eyebrow">{task.parentId ? 'Подзадача' : 'Задача'} · № {task.id.slice(0, 8)}</p>
          <div className="panel-title-row" data-help={editTitle ? PENCIL.title.anchor : undefined}><h1 id="panel-title" className="panel-title">{task.title}</h1><EditButton label="Название" onClick={editTitle} /></div>
          <div className="task-tags"><StatusTag view={view} /><PriorityTag view={view} />{view.coexecutors.length > 0 && <span className="tag task-card-shared">Общая</span>}{task.declinedAt && task.status === 'new' && <span className="tag tag-declined">Отказ</span>}{view.overdue && <span className="tag tag-overdue">Просрочено</span>}</div>
          {parent && <button type="button" className="link-button task-card-parent-link" onClick={() => onOpenParent(parent.id)}>Основная задача: {parent.title}</button>}
          <p className="task-card-division">Подразделение задачи: {taskDivisionLabel(task, lookup.divisions)}</p>
          <dl className="task-card-mobile-facts"><div><dt>Срок</dt><dd><button type="button" disabled={!editDue} onClick={editDue}>{formatDue(task, lookup.today, view.overdue, true)}</button></dd></div><div><dt>{responsibleIdsOf(task).length > 1 ? 'Ответственные' : 'Ответственный'}</dt><dd><button type="button" disabled={!editResponsible} aria-describedby={frozen && editableWhenOpen?.edit ? 'task-card-freeze-reason' : undefined} onClick={editResponsible}>{(view.responsibles ?? [view.responsible]).map(fullName).join(', ')}{(editResponsible || frozen && editableWhenOpen?.edit) && <span>Изменить</span>}</button></dd></div></dl>
        </header>
        {(onDiscussion || history) && <nav className="segmented task-card-quick-nav" aria-label="Разделы задачи">
          <button type="button" onClick={() => jumpTo(propertiesHeading.current)}>Свойства</button>
          {onDiscussion && <button type="button" onClick={onDiscussion}>Обсуждение</button>}
          {history && <button type="button" onClick={() => jumpTo(historyRegion.current)}>История</button>}
        </nav>}
        {attention}
        <section className="panel-description"><div className="task-card-description-label"><span className="mono-label">Описание</span><EditButton label="Описание" onClick={start('description', allowed?.edit)} /></div>{task.description ? <LongText text={task.description} /> : <p className="muted">Описание пока не добавлено.</p>}</section>
        {children}
      </article>
      <aside className="task-card-properties" aria-label="Свойства и история задачи">
        <div className="task-card-properties-heading"><h2 className="mono-label" ref={propertiesHeading} tabIndex={-1}>Свойства</h2>{allowed?.edit && <button type="button" className="link-button" onClick={() => setEditing('requirements')}>Изменить</button>}</div>
        {frozen && (editableWhenOpen?.edit || editableWhenOpen?.manageCoexecutors) && <p id="task-card-freeze-reason" className="task-card-freeze">{task.status === 'review' ? 'На проверке эти свойства не меняются. Сначала верните задачу в работу.' : 'Задача завершена. Свойства доступны только для чтения.'}</p>}
        <div className="task-card-properties-grid">
          {property('Статус', <StatusTag view={view} />, undefined, true)}
          {property(responsibleIdsOf(task).length > 1 ? 'Ответственные' : 'Ответственный', responsibleIdsOf(task).map(id => lookup.users.get(id)).filter((u): u is UserDto => !!u).map(person), editResponsible, true, editResponsible ? PENCIL.responsible.anchor : undefined, frozen && !!editableWhenOpen?.edit)}
          {task.visibility === 'open' && property('Кому открыта', [...(task.audienceOfficeIds ?? []).map(id => lookup.offices.get(id)?.name), ...(task.audienceUnitIds ?? []).map(id => lookup.units.get(id)?.name)].filter(Boolean).join(', '), undefined, true)}
          {property('Постановщик', person(view.author), undefined, true)}
          {property('Соисполнители', view.coexecutors.length ? view.coexecutors.map(person) : <span className="muted">Не добавлены</span>, editCoexecutors, true, editCoexecutors ? PENCIL.coexecutors.anchor : undefined, frozen && !!editableWhenOpen?.manageCoexecutors)}
          <TaskObservers task={task} viewer={viewer} lookup={lookup} refresh={refresh} />
          {property('Срок', <span className={view.overdue ? 'is-overdue' : undefined} data-help={task.status === 'done' ? DUE.done.anchor : DUE.open.anchor}>{formatDue(task, lookup.today, view.overdue, true)}</span>, editDue, false, editDue ? PENCIL.due.anchor : undefined)}
          {property('Приоритет', <PriorityTag view={view} />, editPriority, true, editPriority ? PENCIL.priority.anchor : undefined, frozen && !!(editableWhenOpen?.setPriority || editableWhenOpen?.setHot))}
          {property('Подразделение задачи', taskDivisionLabel(task, lookup.divisions), start('division', allowed?.edit), true, undefined, frozen && !!editableWhenOpen?.edit)}
          {property('Требования к завершению', <><div className="task-card-requirements"><span>{task.requireResultComment ? '✓ Комментарий о результате · от 10 символов' : 'Комментарий о результате необязателен'}</span><span data-help="task.document">{task.requiresDocument ? '✓ Нужен документ' : 'Документ необязателен'}</span></div>{removeButton}</>, undefined, true)}
        </div>
        {history && <div ref={historyRegion} className="task-card-history-region" tabIndex={-1}>{history}</div>}
      </aside>
      {editing && <TaskCardDialog title={labels[editing]} onClose={() => setEditing(null)}>{editors[editing]}</TaskCardDialog>}
    </div>
  }

  return (
    <>
      <div className="panel-title-row" hidden={editing === 'title'} data-help={editTitle ? PENCIL.title.anchor : undefined}>
        <h2 id="panel-title" className="panel-title">
          {task.title}
        </h2>
        <EditButton label="Название" onClick={editTitle} />
      </div>
      {editing === 'title' && <TitleEditor {...editor} />}

      {(task.description || allowed?.edit) && (
        <section className="panel-description">
          <h3 className="mono-label">
            Описание
            <EditButton label="Описание" onClick={start('description', allowed?.edit && Boolean(task.description))} />
          </h3>
          {editing === 'description' ? (
            <DescriptionEditor {...editor} />
          ) : task.description ? (
            <LongText text={task.description} />
          ) : (
            <button type="button" className="link-button" disabled={editing !== null} onClick={() => setEditing('description')}>
              Добавить описание
            </button>
          )}
        </section>
      )}

      <dl className="panel-facts">
        <Fact
          label={responsibleIdsOf(task).length > 1 ? 'Ответственные' : 'Ответственный'}
          onEdit={editResponsible}
          data-help={editResponsible ? PENCIL.responsible.anchor : undefined}
          editor={editing === 'responsible' ? <ResponsibleEditor {...editor} refresh={refresh} /> : undefined}
        >
          {(view.responsibles ?? [view.responsible]).map((user, i) => (
            <Fragment key={user.id}>{i > 0 && ', '}<PersonLink user={user} /></Fragment>
          ))}
          {responsiblePosition && responsibleIdsOf(task).length === 1 && <span className="muted"> · {responsiblePosition}</span>}
        </Fact>
        {(view.coexecutors.length > 0 || allowed?.manageCoexecutors) && (
          <Fact
            label="Соисполнители"
            onEdit={editCoexecutors}
            data-help={editCoexecutors ? PENCIL.coexecutors.anchor : undefined}
            editor={editing === 'coexecutors' ? <CoexecutorsEditor {...editor} viewer={viewer} /> : undefined}
          >
            {view.coexecutors.length > 0
              ? view.coexecutors.map((user, i) => (
                  <Fragment key={user.id}>
                    {i > 0 && ', '}
                    <PersonLink user={user} />
                  </Fragment>
                ))
              : '—'}
          </Fact>
        )}
        <Fact label="Постановщик">
          <PersonLink user={view.author} />
        </Fact>
        <Fact label="Отдел">{view.unit?.name ?? '—'}</Fact>
        <Fact label="Подразделение задачи" onEdit={start('division', allowed?.edit)} editor={editing === 'division' ? <DivisionEditor {...editor} /> : undefined}>{taskDivisionLabel(task, lookup.divisions)}</Fact>
        <Fact
          label="Срок"
          onEdit={editDue}
          data-help={editDue ? PENCIL.due.anchor : undefined}
          editor={editing === 'due' ? <DueEditor {...editor} /> : undefined}
        >
          <span className={`mono due${view.overdue ? ' is-overdue' : ''}`} data-help={task.status === 'done' ? DUE.done.anchor : DUE.open.anchor}>
            {formatDue(task, lookup.today, view.overdue, true)}
          </span>
        </Fact>
        <Fact
          label="Приоритет"
          onEdit={editPriority}
          data-help={editPriority ? PENCIL.priority.anchor : undefined}
          editor={editing === 'priority' ? <PriorityEditor {...editor} allowHot={allowed?.setHot ?? false} allowSet={allowed?.setPriority ?? false} /> : undefined}
        >
          <PriorityTag view={view} />
        </Fact>
        {(task.requiresDocument || allowed?.edit) && (
          <Fact label="Документ" data-help="task.document">
            {allowed?.edit ? (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={task.requiresDocument}
                  disabled={documentAction.busy || editing !== null}
                  onChange={(e) => {
                    const requiresDocument = e.target.checked
                    void documentAction.run(() => update({ requiresDocument }))
                  }}
                />
                <span>
                  Нужен для завершения
                  {task.requiresDocument && <span className="muted"> · {task.attachmentCount > 0 ? 'приложен' : 'пока не приложен'}</span>}
                </span>
              </label>
            ) : task.attachmentCount > 0 ? (
              'Приложен'
            ) : (
              'Нужен, пока не приложен'
            )}
            <ErrorNote error={documentAction.error} />
          </Fact>
        )}
        <Fact label="Создана">{formatDay(moscowDay(task.createdAt), lookup.today)}</Fact>
        {task.completedAt && <Fact label={task.cancelled ? 'Отменена' : 'Завершена'}>{formatDay(moscowDay(task.completedAt), lookup.today)}</Fact>}
        <Fact label="Прогресс">
          подзадачи {task.subtasks.done}/{task.subtasks.total} · чек-лист {task.checklist.done}/{task.checklist.total}
        </Fact>
      </dl>
    </>
  )
}

interface FactProps {
  label: string
  children: ReactNode
  /** Shows the pencil next to the value. */
  onEdit?: () => void
  /** Replaces the value while the field is open. */
  editor?: ReactNode
  /** The anchor a «Помощь» tour points at, if one does (help/tours/task.ts). */
  'data-help'?: string
}

function Fact({ label, children, onEdit, editor, 'data-help': help }: FactProps) {
  return (
    <div className="panel-fact" data-help={help}>
      <dt className="mono-label">{label}</dt>
      <dd>
        {editor ?? (
          <>
            {children}
            <EditButton label={label} onClick={onEdit} />
          </>
        )}
      </dd>
    </div>
  )
}

function EditButton({ label, onClick }: { label: string; onClick?: () => void }) {
  if (!onClick) return null
  return (
    <button type="button" className="edit-button" aria-label={`Изменить: ${label}`} title="Изменить" onClick={onClick}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" />
      </svg>
    </button>
  )
}

/** Description with line breaks kept; past ~6 lines it folds behind «Показать полностью». */
function LongText({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)

  // The panel is a dialog that opens after the first render, so measure on resize rather than once.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(check)
    observer.observe(el)
    check()
    return () => observer.disconnect()
  }, [text])

  return (
    <>
      <p ref={ref} className={`panel-text${expanded ? '' : ' is-clamped'}`}>
        {text}
      </p>
      {(overflows || expanded) && (
        <button type="button" className="link-button" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Свернуть' : 'Показать полностью'}
        </button>
      )}
    </>
  )
}

interface EditorProps {
  task: Task
  lookup: Lookup
  onOpenTask: (id: string) => void
  /** Saves what changed, reloads, closes the editor; throws on failure. */
  update: (changes: Partial<TaskFormValues>, replaceHot?: boolean) => Promise<void>
  viewer: UserDto
  onCancel: () => void
}

function DivisionEditor(props: EditorProps) {
  const [value, setValue] = useState({ divisionScope: props.task.divisionScope, divisionId: props.task.divisionId } as import('@task-manager/shared/model').TaskDivision)
  return <EditorForm {...props} authorId={props.task.authorId} save={() => props.update(value)}>
    <TaskDivisionField value={value} original={props.task as import('@task-manager/shared/model').TaskDivision} divisions={[...props.lookup.divisions.values()]} onChange={setValue} />
  </EditorForm>
}

type EditorFormProps = Pick<EditorProps, 'lookup' | 'onOpenTask' | 'onCancel' | 'viewer'> & {
  /** `replaceHot` repeats the save after «Снять флаг с …». */
  save: (replaceHot?: boolean) => Promise<void>
  /** Author of the edited task, for the «Снять флаг» offer. */
  authorId: string
  /** Only the priority editor: asks the author of the responsible's hot task instead. */
  onAskHot?: (comment: string) => Promise<void>
  /** The responsible of the edited task, named in the ask note. */
  responsibleId?: string
  children: ReactNode
}

/** Draft controls with Save and Cancel; Esc cancels without closing the panel. */
function EditorForm({ save, onCancel, lookup, onOpenTask, viewer, authorId, onAskHot, responsibleId, children }: EditorFormProps) {
  const action = useAction()

  function submit(e: FormEvent) {
    e.preventDefault()
    void action.run(() => save())
  }

  return (
    <form
      className="form inline-edit"
      noValidate
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }}
    >
      {children}
      {onAskHot && responsibleId && canAskHot(action.error, viewer, authorId) ? (
        <HotAskNote
          error={action.error}
          lookup={lookup}
          responsibleId={responsibleId}
          busy={action.busy}
          onAsk={(comment) => void action.run(() => onAskHot(comment))}
        />
      ) : (
        <ErrorNote
          error={action.error}
          lookup={lookup}
          onOpenTask={onOpenTask}
          busy={action.busy}
          onReplaceHot={canReplaceHot(action.error, viewer, lookup, authorId) ? () => void action.run(() => save(true)) : undefined}
        />
      )}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
          {action.busy ? 'Сохраняем…' : 'Сохранить'}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </form>
  )
}

function TitleEditor({ task, update, ...rest }: EditorProps) {
  const [title, setTitle] = useState(task.title)
  async function save() {
    if (!title.trim()) throw new FormError('Введите название задачи.')
    await update({ title: title.trim() })
  }
  return (
    <EditorForm save={save} authorId={task.authorId} {...rest}>
      <input className="input" aria-label="Название" maxLength={200} autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
    </EditorForm>
  )
}

function DescriptionEditor({ task, update, ...rest }: EditorProps) {
  const [description, setDescription] = useState(task.description)
  return (
    <EditorForm save={() => update({ description })} authorId={task.authorId} {...rest}>
      <textarea
        className="input textarea"
        aria-label="Описание"
        rows={6}
        maxLength={10000}
        autoFocus
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
    </EditorForm>
  )
}

function RequirementsEditor({ task, update, ...rest }: EditorProps) {
  const [title, setTitle] = useState(task.title)
  const [requiresDocument, setDocument] = useState(task.requiresDocument)
  const [requireResultComment, setResult] = useState(task.requireResultComment)
  return <EditorForm {...rest} authorId={task.authorId} save={async () => { if (!title.trim()) throw new FormError('Введите название задачи.'); await update({ title: title.trim(), requiresDocument, requireResultComment }) }}>
    <label className="field"><span className="field-label">Название</span><input className="input" maxLength={200} autoFocus value={title} onChange={event => setTitle(event.target.value)} /></label>
    <label className="check-row"><input type="checkbox" checked={requiresDocument} onChange={event => setDocument(event.target.checked)} />Нужен документ</label>
    <label className="check-row"><input type="checkbox" checked={requireResultComment} onChange={event => setResult(event.target.checked)} />Не закрывать без комментария о результате</label>
    <p className="field-hint">Если включено, при каждой сдаче нужен текст результата не короче 10 символов. Файл не заменяет комментарий.</p>
  </EditorForm>
}

function CoexecutorsEditor({ task, update, viewer, ...rest }: EditorProps & { viewer: UserDto }) {
  const [ids, setIds] = useState(task.coexecutorIds)
  // Someone disabled or out of the viewer's reach stays listed while still on the task, so saving does
  // not drop them silently; new people follow the assignment rule (canAssign), like the server.
  const options = [...rest.lookup.users.values()]
    .filter(
      (user) =>
        !responsibleIdsOf(task).includes(user.id) &&
        (task.coexecutorIds.includes(user.id) || (!task.observerIds.includes(user.id) && !user.disabled && (rest.lookup.assignableUserIds?.has(user.id) ?? canAssign(viewer, user.id, rest.lookup.org)))),
    )
    .sort(byName)
  return (
    <EditorForm save={() => update({ coexecutorIds: ids })} authorId={task.authorId} viewer={viewer} {...rest}>
      <PeoplePicker mode="multi" label="Соисполнители" hideLabel options={options} value={ids} onChange={setIds} placeholder="Добавить соисполнителя" autoFocus />
    </EditorForm>
  )
}

function DueEditor({ task, update, ...rest }: EditorProps) {
  const [dueDate, setDueDate] = useState(task.dueDate)
  const [dueTime, setDueTime] = useState(task.dueTime ?? '')
  async function save() {
    if (!dueDate) throw new FormError('Укажите срок — дата обязательна.')
    await update({ dueDate, dueTime })
  }
  return (
    <EditorForm save={save} authorId={task.authorId} {...rest}>
      <div className="field-row">
        <input className="input" type="date" aria-label="Дата" required autoFocus value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        <input className="input" type="time" aria-label="Время (МСК), необязательно" value={dueTime} onChange={(e) => setDueTime(e.target.value)} />
      </div>
    </EditorForm>
  )
}

/**
 * The levels the priority editor offers: the current one, «Горит» to whoever may set it (setHot), the other levels only to whoever
 * may change the priority (setPriority). Right 9 alone gets the current level and «Горит» on a task that is not hot; on a hot one
 * it may take the flag off, so every level. What the server allows (tasks/service.ts), not more.
 */
export function priorityChoices(current: Priority, allowed: Pick<AllowedActions, 'setHot' | 'setPriority'>): Priority[] {
  return PRIORITIES.filter((p) => p === current || (p === 'hot' ? allowed.setHot : allowed.setPriority))
}

function PriorityEditor({ task, update, allowHot, allowSet, ...rest }: EditorProps & { allowHot: boolean; allowSet: boolean }) {
  const [priority, setPriority] = useState(task.priority)
  const options = priorityChoices(task.priority, { setHot: allowHot, setPriority: allowSet })
  return (
    <EditorForm
      save={(replace) => update({ priority }, replace)}
      authorId={task.authorId}
      responsibleId={task.responsibleId}
      onAskHot={async (comment) => {
        await hotRequestApi.ask(task.id, comment ? { comment } : {})
        // Nothing else to save: closes the editor and reloads the card, which now shows the request.
        await update({})
      }}
      {...rest}
    >
      <select className="input" aria-label="Приоритет" autoFocus value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
        {options.map((p) => (
          <option key={p} value={p} disabled={p === 'hot' && !allowHot}>
            {PRIORITY_LABELS[p]}
          </option>
        ))}
      </select>
    </EditorForm>
  )
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id))
}
