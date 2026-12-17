import { useState } from 'react'
import { isOverdue, MAX_CHECKLIST_ITEMS, MAX_SUBTASKS_AT_CREATE, type NewSubtaskInput, type UserDto, type TaskDivision, type DivisionDto } from '@task-manager/shared/model'
import { TaskDivisionField } from '../structure/DivisionFields'
import { upgradeTaskDivision } from '../structure/model'
import { ChecklistEditor, withPending } from './ChecklistEditor'
import { PeoplePicker } from './PeoplePicker'
import { Field } from './ui'
import './subtask-rows.css'

/** One row of «Подзадачи» in the new-task form: a subtask that is made together with the task. */
export interface SubtaskDraft {
  divisionScope?: TaskDivision['divisionScope']
  divisionId?: string | null
  /** Tells the rows apart for React and for focus; kept in the draft so that a restored row is the same row. */
  key: string
  title: string
  /** '' until somebody is chosen. */
  responsibleId: string
  /** YYYY-MM-DD, Moscow. */
  dueDate: string
  /** HH:mm, or '' when only the day matters. */
  dueTime: string
  /** The due date or time was typed into this row: it no longer follows the task's. */
  dueEdited: boolean
  checklist: string[]
  /** Typed into «Новый пункт» of this row, not added yet. */
  newItem: string
}

export interface Due {
  dueDate: string
  dueTime: string
}

let rowCounter = 0
/** Not crypto.randomUUID: it does not exist outside secure contexts (a form opened over plain http on a local address). */
export const newRowKey = () => `row-${Date.now().toString(36)}-${(rowCounter++).toString(36)}`

/** An empty row with the due date and time of the task: what a subtask has until somebody changes it. */
export function newSubtaskDraft(due: Due): SubtaskDraft {
  return { key: newRowKey(), title: '', responsibleId: '', dueDate: due.dueDate, dueTime: due.dueTime, dueEdited: false, checklist: [], newItem: '', divisionScope: 'unspecified', divisionId: null }
}

/** Rows whose due date nobody has touched take the new due date and time of the task. */
export function followDue(rows: SubtaskDraft[], due: Due): SubtaskDraft[] {
  return rows.map((row) =>
    row.dueEdited || (row.dueDate === due.dueDate && row.dueTime === due.dueTime) ? row : { ...row, dueDate: due.dueDate, dueTime: due.dueTime },
  )
}

/**
 * Nothing typed or chosen in the row (its due date is the task's, not a choice): it is left out when the form is sent
 * and is no reason to keep a draft. Takes a row as any version of the form saved it, so a missing field counts as empty.
 */
export const isBlankRow = (row: Partial<SubtaskDraft>) => !row.title?.trim() && !row.responsibleId && !row.checklist?.length && !row.newItem?.trim()

/** The text left in «Новый пункт» of every row becomes the last item of its checklist, as for the task itself. */
export const settleRows = (rows: SubtaskDraft[]): SubtaskDraft[] =>
  rows.map((row) => ({ ...row, checklist: withPending(row.checklist, row.newItem), newItem: '' }))

/**
 * The first thing missing in a row that has something in it, as the message for the form; null when all is well.
 * Rows are numbered as the person sees them, blank ones counted.
 */
export function checkRows(rows: SubtaskDraft[]): string | null {
  for (const [index, row] of rows.entries()) {
    if (isBlankRow(row)) continue
    const where = `Подзадача ${index + 1}: `
    if (!row.title.trim()) return `${where}укажите название.`
    if (!row.responsibleId) return `${where}выберите ответственного.`
    if (!row.dueDate) return `${where}укажите срок — дата обязательна.`
  }
  return null
}

/** The rows as the `subtasks` of POST /api/tasks: only those with something in them. */
export function toSubtaskInputs(rows: SubtaskDraft[] | undefined): NewSubtaskInput[] {
  return (rows ?? [])
    .filter((row) => !isBlankRow(row))
    .map((row) => ({
      title: row.title.trim(),
      visibility: 'private', responsibleId: row.responsibleId,
      divisionScope: row.divisionScope ?? 'unspecified',
      divisionId: row.divisionId ?? null,
      dueDate: row.dueDate,
      ...(row.dueTime ? { dueTime: row.dueTime } : {}),
      ...(row.checklist.length > 0 ? { checklist: row.checklist } : {}),
    }))
}

/**
 * The rows of a draft as any version of the form saved it: anything but a list is no rows, what is no object is no row,
 * a field a row lacks or holds in a wrong shape is empty (a due date is the task's). It is cheap, so the form reads its
 * rows like this on every render: a draft of an older shape is drawn instead of breaking the form, which would break
 * it again at every opening, as the draft stays in the browser.
 */
export function readRows(raw: unknown, due: Due): SubtaskDraft[] {
  if (!Array.isArray(raw)) return []
  const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
  return raw.flatMap((item, index): SubtaskDraft[] => {
    if (typeof item !== 'object' || item === null) return []
    const row = item as Record<string, unknown>
    return [
      {
        key: text(row.key) || `row-${index}`,
        title: text(row.title),
        responsibleId: text(row.responsibleId),
        dueDate: text(row.dueDate, due.dueDate),
        dueTime: text(row.dueTime, due.dueTime),
        dueEdited: row.dueEdited === true,
        checklist: Array.isArray(row.checklist) ? row.checklist.filter((entry): entry is string => typeof entry === 'string') : [],
        newItem: text(row.newItem),
        ...upgradeTaskDivision({ ...(Object.hasOwn(row, 'divisionScope') ? { divisionScope: row.divisionScope as TaskDivision['divisionScope'] } : {}), ...(Object.hasOwn(row, 'divisionId') ? { divisionId: row.divisionId as string | null } : {}) }),
      },
    ]
  })
}

/**
 * The rows of a restored draft, made right: no more than the limit, a due date of the task for the rows that never
 * had one of their own, keys that are unique, checklists without blank items, and nobody in a row who can no longer
 * be given a task (the person chooses again).
 */
export function restoreRows(raw: unknown, due: Due, canPick: (userId: string) => boolean): SubtaskDraft[] {
  const seen = new Set<string>()
  return readRows(raw, due)
    .slice(0, MAX_SUBTASKS_AT_CREATE)
    .map((row) => {
      const key = seen.has(row.key) ? newRowKey() : row.key
      seen.add(key)
      return {
        ...row,
        key,
        responsibleId: row.responsibleId && canPick(row.responsibleId) ? row.responsibleId : '',
        dueDate: row.dueEdited ? row.dueDate : due.dueDate,
        dueTime: row.dueEdited ? row.dueTime : due.dueTime,
        checklist: row.checklist.filter((item) => item.trim() !== '').slice(0, MAX_CHECKLIST_ITEMS),
      }
    })
}

interface Props {
  context?: TaskDivision
  divisions?: DivisionDto[]
  rows: SubtaskDraft[]
  /** Who may be the responsible of a subtask: the same people as for the task. */
  options: UserDto[]
  /** What a new row starts with: the due date and time of the task. */
  due: Due
  onAdd: (row: SubtaskDraft) => void
  onChange: (key: string, patch: Partial<SubtaskDraft>) => void
  onRemove: (key: string) => void
}

interface CardProps {
  divisions: DivisionDto[]
  row: SubtaskDraft
  /** 1-based, as the person sees it. */
  number: number
  options: UserDto[]
  autoFocus: boolean
  onChange: (key: string, patch: Partial<SubtaskDraft>) => void
  onRemove: (key: string) => void
}

/** One subtask: title, responsible, due date and time, checklist. */
function SubtaskCard({ row, number, options, autoFocus, onChange, onRemove, divisions }: CardProps) {
  const { title, responsibleId, dueDate, dueTime, checklist, newItem } = row
  return (
    <div className="subtask-row" role="group" aria-label={`Подзадача ${number}`}>
      <div className="subtask-row-head">
        <span className="subtask-row-title" aria-hidden="true">
          Подзадача {number}
        </span>
        <button type="button" className="subtask-remove" aria-label={`Удалить подзадачу ${number}`} onClick={() => onRemove(row.key)}>
          ✕
        </button>
      </div>
      <Field label="Название">
        <input className="input" maxLength={200} autoFocus={autoFocus} value={title} onChange={(e) => onChange(row.key, { title: e.target.value })} />
      </Field>
      <PeoplePicker
        mode="single"
        label="Ответственный"
        options={options}
        value={responsibleId}
        onChange={(id) => onChange(row.key, { responsibleId: id })}
        placeholder="Выберите ответственного"
      />
      <TaskDivisionField value={upgradeTaskDivision(row)} divisions={divisions} onChange={context => onChange(row.key, context)} />
      <div className="field-row task-creation-deadline">
        <Field label="Срок">
          <input
            className="input"
            type="date"
            required
            value={dueDate}
            onChange={(e) => onChange(row.key, { dueDate: e.target.value, dueEdited: true })}
          />
        </Field>
        <Field label="Время (МСК)" hint="Необязательно">
          <input
            className="input"
            type="time"
            value={dueTime}
            onChange={(e) => onChange(row.key, { dueTime: e.target.value, dueEdited: true })}
          />
        </Field>
      </div>
      {row.dueDate && isOverdue({ status: 'new', dueDate: row.dueDate, dueTime: row.dueTime || null }, new Date()) && <p className="task-deadline-error">У подзадачи {number} уже прошёл срок. Выберите новую дату или время по Москве, чтобы создать все задачи.</p>}
            <ChecklistEditor
        items={checklist}
        pending={newItem}
        owner={`подзадачи ${number}`}
        onChange={(items, pending) => onChange(row.key, { checklist: items, newItem: pending })}
      />
    </div>
  )
}

/**
 * «Подзадачи» of the new-task form: a card per subtask and «+ Подзадача». All of them are made together with the
 * task, all or nothing.
 */
export function SubtaskRows({ rows, options, due, onAdd, onChange, onRemove, context, divisions = [] }: Props) {
  // The row the person has just added takes the focus; rows restored from a draft do not.
  const [focusKey, setFocusKey] = useState<string | null>(null)

  function add() {
    const row = { ...newSubtaskDraft(due), ...context }
    setFocusKey(row.key)
    onAdd(row)
  }

  return (
    <div className="field subtask-block">
      <span className="field-label">Подзадачи</span>
      {rows.length === 0 && <span className="field-hint">У каждой свой ответственный и срок. Создаются вместе с задачей.</span>}
      {rows.length > 0 && (
        <ul className="subtask-rows">
          {rows.map((row, index) => (
            <li key={row.key}>
              <SubtaskCard row={row} number={index + 1} options={options} divisions={divisions} autoFocus={row.key === focusKey} onChange={onChange} onRemove={onRemove} />
            </li>
          ))}
        </ul>
      )}
      {rows.length < MAX_SUBTASKS_AT_CREATE ? (
        <button type="button" className="btn btn-secondary subtask-add" onClick={add}>
          + Подзадача
        </button>
      ) : (
        <span className="field-hint">Больше {MAX_SUBTASKS_AT_CREATE} подзадач сразу не добавить: остальные — из карточки задачи.</span>
      )}
    </div>
  )
}
