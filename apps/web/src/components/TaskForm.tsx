import { useEffect, useState, type FormEvent } from 'react'
import {
  DEFAULT_PRIORITY,
  isOverdue,
  responsibleIdsOf,
  MAX_SUBTASKS_AT_CREATE,
  PRIORITIES,
  PRIORITY_LABELS,
  type CreateTaskInput,
  type Priority,
  type Task,
  type TaskDivision,
  type UpdateTaskInput,
  type UserDto,
} from '@task-manager/shared/model'
import { errorCode, FormError } from '../api/errors'
import { moscowToday } from '../dates'
import { useDraft } from '../drafts'
import { activeUsers, type Lookup } from '../workspace'
import { ChecklistEditor, withPending } from './ChecklistEditor'
import { PeoplePicker } from './PeoplePicker'
import { canAskHot, HotAskNote, type AskHot } from './HotRequests'
import { checkRows, followDue, isBlankRow, readRows, restoreRows, settleRows, SubtaskRows, toSubtaskInputs, type SubtaskDraft } from './SubtaskRows'
import { canReplaceHot, ErrorNote, Field, useAction } from './ui'
import { TaskAudienceFields } from './TaskAudienceFields'
import { TaskDivisionField } from '../structure/DivisionFields'
import { upgradeTaskDivision } from '../structure/model'
import { taskContextProblem } from '../structure/taskContext'

export interface TaskFormValues {
  visibility?: 'private' | 'open'
  responsibleIds?: string[]
  audienceOfficeIds?: string[]
  audienceUnitIds?: string[]
  divisionScope?: TaskDivision['divisionScope']
  divisionId?: string | null
  title: string
  description: string
  responsibleId: string
  coexecutorIds: string[]
  priority: Priority
  /** YYYY-MM-DD, Moscow. */
  dueDate: string
  /** HH:mm, or '' when only the day matters. */
  dueTime: string
  requiresDocument: boolean
  requireResultComment?: boolean
  /** Checklist items typed into the new-task form, in order. A draft saved before they existed has none: read it with `?? []`. */
  checklist: string[]
  /** Subtasks made together with a new task (the form of a subtask has none). A draft saved before they existed has none: read it with `rowsOf`. */
  subtasks: SubtaskDraft[]
  /** Set by the «Снять флаг с …» button for one repeated request; never kept in a draft. */
  replaceHot?: true
  /** Set by «Попросить» in the same way: the task is made «Высокий» and the request for «Горит» follows. */
  askHot?: AskHot
}

export function newTaskValues(responsibleId: string): TaskFormValues {
  return {
    visibility: 'private',
    title: '',
    description: '',
    responsibleId,
    coexecutorIds: [],
    priority: DEFAULT_PRIORITY,
    dueDate: moscowToday(),
    dueTime: '',
    requiresDocument: false,
    requireResultComment: false,
    checklist: [],
    subtasks: [],
    divisionScope: 'unspecified',
    divisionId: null,
  }
}

export function taskValues(task: Task): TaskFormValues {
  return {
    visibility: task.visibility === 'legacy' ? undefined : task.visibility,
    responsibleIds: responsibleIdsOf(task),
    audienceOfficeIds: task.audienceOfficeIds, audienceUnitIds: task.audienceUnitIds,
    title: task.title,
    description: task.description,
    responsibleId: task.responsibleId,
    coexecutorIds: task.coexecutorIds,
    priority: task.priority,
    dueDate: task.dueDate,
    dueTime: task.dueTime ?? '',
    requiresDocument: task.requiresDocument,
    requireResultComment: task.requireResultComment,
    // Existing items are edited in the card, not in this form.
    checklist: [],
    subtasks: [],
    divisionScope: task.divisionScope,
    divisionId: task.divisionId,
  }
}

/** Body for POST /api/tasks; `parentId` makes it a subtask. A new task takes its subtasks with it, the blank rows left out. */
export function toCreateInput(values: TaskFormValues, parentId?: string): CreateTaskInput {
  const subtasks = parentId ? [] : toSubtaskInputs(values.subtasks)
  return {
    visibility: values.visibility ?? 'private',
    ...(values.visibility === 'open' ? { responsibleIds: values.responsibleIds, audienceOfficeIds: values.audienceOfficeIds, audienceUnitIds: values.audienceUnitIds } : {}),
    title: values.title,
    description: values.description,
    responsibleId: values.responsibleId,
    coexecutorIds: values.coexecutorIds,
    priority: values.priority,
    dueDate: values.dueDate,
    ...(values.dueTime ? { dueTime: values.dueTime } : {}),
    requiresDocument: values.requiresDocument,
    requireResultComment: values.requireResultComment ?? false,
    divisionScope: values.divisionScope ?? 'unspecified',
    divisionId: values.divisionId ?? null,
    ...(values.checklist?.length ? { checklist: values.checklist } : {}),
    ...(subtasks.length > 0 ? { subtasks } : {}),
    ...(parentId ? { parentId } : {}),
    ...(values.replaceHot ? { replaceHot: true as const } : {}),
  }
}

/** Body for PATCH /api/tasks/:id: only the fields that changed. Coexecutors go through PUT /coexecutors. */
export function toUpdateInput(before: TaskFormValues, after: TaskFormValues): UpdateTaskInput {
  const patch: UpdateTaskInput = {}
  if (after.visibility !== before.visibility) patch.visibility = after.visibility
  for (const key of ['responsibleIds', 'audienceOfficeIds', 'audienceUnitIds'] as const) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) patch[key] = after[key]
  }
  if (after.title !== before.title) patch.title = after.title
  if (after.description !== before.description) patch.description = after.description
  if (after.responsibleId !== before.responsibleId) patch.responsibleId = after.responsibleId
  if (after.requiresDocument !== before.requiresDocument) patch.requiresDocument = after.requiresDocument
  if (after.requireResultComment !== before.requireResultComment) patch.requireResultComment = after.requireResultComment ?? false
  if (after.dueDate !== before.dueDate) patch.dueDate = after.dueDate
  if (after.dueTime !== before.dueTime) patch.dueTime = after.dueTime || null
  if (after.priority !== before.priority) patch.priority = after.priority
  if (after.divisionScope !== before.divisionScope || after.divisionId !== before.divisionId) {
    patch.divisionScope = after.divisionScope ?? 'unspecified'
    patch.divisionId = after.divisionId ?? null
  }
  return patch
}

interface Props {
  initial: TaskFormValues
  lookup: Lookup
  /** Who may be the responsible (policy: canCreateTask / canCreateSubtask). */
  canAssign: (user: UserDto) => boolean
  /** «Горит» is set by the task's author (who fills this form) and the owner. */
  allowHot: boolean
  /** Who is filling the form; lets the «Снять флаг» offer follow the author-or-owner rule. Without it, `allowHot` decides. */
  viewer?: UserDto
  submitLabel: string
  /** Throws on failure; the error is shown under the form. */
  onSubmit: (values: TaskFormValues) => Promise<void>
  onCancel?: () => void
  onOpenTask?: (id: string) => void
  /** Keep an unsent form as a draft under this key (new task: per user; subtask: per parent). */
  draftKey?: string
  /** The form makes a subtask: no «Подзадачи» block, a subtask has none of its own. */
  isSubtask?: boolean
  parentTask?: Task
  /** Existing tasks edit their checklist in the card; this form must not offer unsaved new items. */
  editing?: boolean
}

/** The rows of the form as a list of whole rows: a draft saved before the subtasks existed has none, an older one may lack fields. */
const rowsOf = (values: TaskFormValues): SubtaskDraft[] => readRows(values.subtasks, values)

/** A form with nothing typed yet is not worth keeping as a draft. */
const isBlank = (values: TaskFormValues) =>
  !values.title.trim() &&
  !values.description.trim() &&
  !values.audienceOfficeIds?.length &&
  !values.audienceUnitIds?.length &&
  values.coexecutorIds.length === 0 &&
  !values.checklist?.length &&
  rowsOf(values).every(isBlankRow)

export function TaskForm({ initial, lookup, canAssign, allowHot, submitLabel, onSubmit, onCancel, onOpenTask, draftKey, viewer, isSubtask, parentTask, editing = false }: Props) {
  const draft = useDraft<TaskFormValues>(draftKey ?? null, initial, isBlank)
  const { value: rawValues, restored } = draft
  const values = upgradeTaskDivision(rawValues)
  const action = useAction()
  const [draftDismissed, setDraftDismissed] = useState(false)
  const set = <K extends keyof TaskFormValues>(key: K, value: TaskFormValues[K]) => draft.set((v) => ({ ...v, [key]: value }))
  const [newItem, setNewItem] = useState('')
  const checklist = values.checklist ?? []
  const subtasks = rowsOf(values)
  // A new due date or time of the task goes to the subtasks that were not given their own.
  const setDue = (patch: Partial<Pick<TaskFormValues, 'dueDate' | 'dueTime'>>) =>
    draft.set((v) => {
      const next = { ...v, ...patch }
      return { ...next, subtasks: followDue(rowsOf(v), { dueDate: next.dueDate, dueTime: next.dueTime }) }
    })
  const addRow = (row: SubtaskDraft) =>
    draft.set((v) => (rowsOf(v).length >= MAX_SUBTASKS_AT_CREATE ? v : { ...v, subtasks: [...rowsOf(v), row] }))
  const changeRow = (key: string, patch: Partial<SubtaskDraft>) =>
    draft.set((v) => ({ ...v, subtasks: rowsOf(v).map((row) => (row.key === key ? { ...row, ...patch } : row)) }))
  const removeRow = (key: string) => draft.set((v) => ({ ...v, subtasks: rowsOf(v).filter((row) => row.key !== key) }))

  const pastDeadline = (due: { dueDate: string; dueTime: string }, now = new Date()) => !!due.dueDate && isOverdue({ status: 'new', dueDate: due.dueDate, dueTime: due.dueTime || null }, now)
  const deadlineMessage = 'Срок задачи уже прошёл. Выберите новую дату или время по Москве.'
  const people = activeUsers(lookup)
  const reports = people.filter(u => u.managerId === viewer?.id)
  const assignable = (u: UserDto) => lookup.assignableUserIds?.has(u.id) ?? canAssign(u)
  const responsibleOptions = people.filter((user) => assignable(user) || user.id === initial.responsibleId)
  const current = lookup.users.get(initial.responsibleId)
  if (current && !responsibleOptions.includes(current)) responsibleOptions.unshift(current)
  // Coexecutors follow the same assignment rule as the responsible (the server checks it too).
  const coexecutorOptions = people.filter(
    (user) => !(values.responsibleIds ?? [values.responsibleId]).includes(user.id) && (assignable(user) || values.coexecutorIds.includes(user.id)),
  )
  const priorities = PRIORITIES.filter((p) => p !== 'hot' || allowHot || initial.priority === 'hot')

  // A restored draft may name someone who can no longer be assigned: fall back to the default responsible.
  useEffect(() => {
    if (!restored) return
    draft.set((v) => ({
      ...v,
      responsibleId: responsibleOptions.some((user) => user.id === v.responsibleId) ? v.responsibleId : initial.responsibleId,
      coexecutorIds: v.coexecutorIds.filter((id) => lookup.users.has(id)),
      checklist: v.checklist ?? [],
      subtasks: restoreRows(v.subtasks, v, (id) => responsibleOptions.some((user) => user.id === id)),
    }))
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function submit(e: FormEvent) {
    e.preventDefault()
    send(false)
  }

  function send(replaceHot: boolean, askHot?: AskHot) {
    void action.run(async () => {
      if (!values.title.trim()) throw new FormError('Введите название задачи.')
      if (!values.responsibleId) throw new FormError('Выберите ответственного.')
      if (!editing && pastDeadline(values)) throw new FormError(deadlineMessage)
      if (values.visibility === 'open' && !values.audienceOfficeIds?.length && !values.audienceUnitIds?.length) throw new FormError('Выберите отдел или офис аудитории.')
      if (!values.dueDate) throw new FormError('Укажите срок — дата обязательна.')
      const contextProblem = taskContextProblem(values, lookup.divisions)
      if (contextProblem) throw new FormError(contextProblem)
      // What is left in «Новый пункт» of a subtask is its last item, as for the task; a row with something in it needs its own title, responsible and date.
      const rows = isSubtask ? [] : settleRows(subtasks)
      const problem = checkRows(rows)
      if (problem) throw new FormError(problem)
      for (const [index, row] of rows.entries()) {
        if (isBlankRow(row)) continue
        if (!editing && pastDeadline(row)) throw new FormError(`У подзадачи ${index + 1} уже прошёл срок. Выберите новую дату или время по Москве, чтобы создать все задачи.`)
        const problem = taskContextProblem(row, lookup.divisions)
        if (problem) throw new FormError(`Подзадача ${index + 1}: ${problem}`)
      }
      await onSubmit({
        ...values,
        title: values.title.trim(),
        // Text typed into «Новый пункт» but not added yet is not lost.
        checklist: withPending(checklist, newItem),
        subtasks: rows,
        coexecutorIds: values.coexecutorIds.filter((id) => id !== values.responsibleId),
        ...(replaceHot ? { replaceHot: true as const } : {}),
        // The flag is not set now: the task starts «Высокий» and the request goes out once it exists.
        ...(askHot ? { priority: 'high' as const, askHot } : {}),
      })
      draft.clear()
    })
  }

  return (
    <form className={`form task-editor-form${!isSubtask && !editing ? ' task-creation-form' : ''}`} onSubmit={submit} noValidate>
      {restored && !draftDismissed && (
        <p className="draft-note">
          Восстановлен черновик ·{' '}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              draft.clear()
              setDraftDismissed(true)
            }}
          >
            Очистить
          </button>
        </p>
      )}
      {/*
        The `data-help` boxes are the places the «Помощь» tours point at (help/tours/tasks.ts), in the order of the form. They sit on
        wrappers, not on the fields: a tour never focuses a field (on a phone that would raise the keyboard, and a picker opens its
        list on focus). A wrapper of several blocks is a `.form` of its own, so that the gaps between them stay as they were.
      */}
      <div data-help="create.title">
        <Field label="Название">
          <input className="input" maxLength={200} value={values.title} onChange={(e) => set('title', e.target.value)} />
        </Field>
      </div>
      <div data-help="create.description">
        <Field label="Описание">
          <textarea
            className="input textarea"
            rows={3}
            maxLength={10000}
            value={values.description}
            onChange={(e) => set('description', e.target.value)}
          />
        </Field>
      </div>
      <div className="form" data-help="create.assignees">
        <TaskAudienceFields values={values} lookup={lookup} people={reports} viewer={viewer} parent={parentTask} editing={editing} change={patch => draft.set(v => ({ ...v, ...patch }))} />
        {values.visibility !== 'open' && <PeoplePicker
          mode="single"
          label="Ответственный"
          options={responsibleOptions}
          value={values.responsibleId}
          onChange={id => draft.set(v => ({ ...v, responsibleId: id, responsibleIds: [id] }))}
          placeholder="Выберите ответственного"
        />}
        <div data-help="create.coexecutors">
          <PeoplePicker
            mode="multi"
            label="Соисполнители"
            options={coexecutorOptions}
            value={values.coexecutorIds}
            onChange={(ids) => set('coexecutorIds', ids)}
            placeholder="Добавить соисполнителя"
          />
        </div>
      </div>
      <TaskDivisionField value={values} divisions={[...lookup.divisions.values()]} onChange={context => draft.set(v => ({ ...v, ...context }))} />
      <div data-help="create.priority">
        <Field label="Приоритет">
          <select className="input" value={values.priority} onChange={(e) => set('priority', e.target.value as Priority)}>
            {priorities.map((priority) => (
              <option key={priority} value={priority} disabled={priority === 'hot' && !allowHot}>
                {PRIORITY_LABELS[priority]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className={editing ? 'field-row' : 'field-row task-creation-deadline'} data-help="create.due">
        <Field label="Срок">
          <input className="input" type="date" required value={values.dueDate} onChange={(e) => setDue({ dueDate: e.target.value })} />
        </Field>
        <Field label="Время (МСК)" hint="Необязательно">
          <input className="input" type="time" value={values.dueTime} onChange={(e) => setDue({ dueTime: e.target.value })} />
        </Field>
      </div>
      {!editing && pastDeadline(values) && <p className="task-deadline-error" role="alert">{deadlineMessage}</p>}
      <div className="form" data-help="create.submit">
        <label className="check-row" data-help="create.document">
          <input
            type="checkbox"
            checked={values.requiresDocument}
            onChange={(e) => set('requiresDocument', e.target.checked)}
          />
          Нужен документ — без вложения задачу не завершить
        </label>
        <label className="check-row"><input type="checkbox" checked={values.requireResultComment ?? false} onChange={event => set('requireResultComment', event.target.checked)} />Не закрывать без комментария о результате</label>
        {values.requireResultComment && <p className="field-hint">При каждой сдаче нужен текст результата не короче 10 символов. Файл не заменяет комментарий.</p>}
        {!editing && <div data-help="create.checklist">
          <ChecklistEditor
            items={checklist}
            pending={newItem}
            onChange={(items, pending) => {
              if (items !== checklist) set('checklist', items)
              setNewItem(pending)
            }}
          />
        </div>}
        {!isSubtask && !editing && (
          <div data-help="create.subtasks">
            <SubtaskRows
              rows={subtasks}
              options={responsibleOptions}
              due={{ dueDate: values.dueDate, dueTime: values.dueTime }}
              context={values}
              divisions={[...lookup.divisions.values()]}
              onAdd={addRow}
              onChange={changeRow}
              onRemove={removeRow}
            />
          </div>
        )}
        {canAskHot(action.error, viewer, viewer?.id ?? '') ? (
          <HotAskNote
            error={action.error}
            lookup={lookup}
            responsibleId={values.responsibleId}
            busy={action.busy}
            onAsk={(comment) => send(false, { comment })}
          />
        ) : (
          <ErrorNote
            error={action.error}
            lookup={lookup}
            onOpenTask={onOpenTask}
            busy={action.busy}
            onReplaceHot={
              (viewer ? canReplaceHot(action.error, viewer, lookup, viewer.id) : allowHot && errorCode(action.error) === 'hot_limit')
                ? () => send(true)
                : undefined
            }
          />
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={action.busy}>
            {action.busy ? 'Сохраняем…' : submitLabel}
          </button>
          {onCancel && (
            <button type="button" className="btn btn-secondary" onClick={onCancel}>
              Отмена
            </button>
          )}
        </div>
      </div>
    </form>
  )
}
