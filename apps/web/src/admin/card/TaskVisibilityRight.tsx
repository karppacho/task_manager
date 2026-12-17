import { useId, useState } from 'react'
import { RIGHTS_CHANGE_MESSAGES, type RightsChangeRefusal, type TaskVisibilityScope, type UserDto } from '@task-manager/shared/model'
import { officeAudienceChoices, toggleAudienceIds } from '../../components/taskAudienceChoices'
import type { Lookup } from '../../workspace'
import type { TaskVisibilityDraft } from '../rightsModel'

const MODE_LABELS = {
  inherit: 'Как у отдела',
  default: 'Обычный доступ',
  selected: 'Выборочно',
  all: 'Вся компания',
} as const satisfies Record<TaskVisibilityDraft['mode'], string>
const MODES = ['inherit', 'default', 'selected', 'all'] as const

interface TaskVisibilityRightProps {
  value: TaskVisibilityDraft
  fromUnit: boolean
  disabled: boolean
  locked: RightsChangeRefusal | null
  lookup: Lookup
  user: UserDto
  onChange: (value: TaskVisibilityDraft) => void
}

export function TaskVisibilityRight({ value, fromUnit, disabled, locked, lookup, user, onChange }: TaskVisibilityRightProps) {
  const radioName = useId()
  const titleId = useId()
  const hintId = useId()
  const [open, setOpen] = useState(true)
  const hints: Record<TaskVisibilityDraft['mode'], string> = {
    inherit: fromUnit ? 'Сейчас отдел видит задачи всей компании.' : 'Сейчас у отдела обычный доступ по оргструктуре и участию в задачах.',
    default: 'Доступ по оргструктуре и участию в задачах.',
    selected: 'Свой отдел и офис отмечены по профилю. Дополнительные галочки добавляют открытые задачи, адресованные выбранным отделам и офисам.',
    all: 'Доступ к задачам всей компании.',
  }

  return (
    <>
      <span id={titleId} className="rights-title">Видимость задач</span>
      <span id={hintId} className="muted rights-hint rights-task-visibility-hint">{hints[value.mode]}</span>
      <div className="rights-choices" role="radiogroup" aria-labelledby={titleId} aria-describedby={hintId}>
        {MODES.map(mode => (
          <label key={mode} className={`chip rights-task-visibility-mode${mode === value.mode ? ' is-active' : ''}`}
            title={locked ? RIGHTS_CHANGE_MESSAGES[locked] : undefined}>
            <input type="radio" name={radioName} value={mode} checked={mode === value.mode} disabled={disabled}
              onChange={() => onChange({ ...value, mode })} />
            {MODE_LABELS[mode]}
          </label>
        ))}
      </div>
      {value.mode === 'selected' && (
        <TaskVisibilityPlaces value={value.scope} disabled={disabled} lookup={lookup} user={user}
          open={open} onToggle={setOpen} onChange={scope => onChange({ ...value, scope })} />
      )}
    </>
  )
}

interface TaskVisibilityPlacesProps {
  value: TaskVisibilityScope
  disabled: boolean
  lookup: Lookup
  user: UserDto
  open: boolean
  onToggle: (open: boolean) => void
  onChange: (value: TaskVisibilityScope) => void
}

function TaskVisibilityPlaces({ value, disabled, lookup, user, open, onToggle, onChange }: TaskVisibilityPlacesProps) {
  const { divisions, standaloneOfficeIds } = officeAudienceChoices(lookup)
  const unitIds = new Set(value.unitIds)
  const officeIds = new Set(value.officeIds)
  const additional = [...unitIds].filter(id => id !== user.unitId && lookup.units.has(id)).length
    + [...officeIds].filter(id => id !== user.officeId && lookup.offices.has(id)).length

  function toggle(field: keyof TaskVisibilityScope, ids: readonly string[], checked: boolean) {
    const own = field === 'unitIds' ? user.unitId : user.officeId
    const selectable = ids.filter(id => id !== own)
    onChange({ ...value, [field]: toggleAudienceIds(value[field], selectable, checked).sort() })
  }

  function office(id: string, division?: string) {
    const place = lookup.offices.get(id)
    if (!place) return null
    const own = id === user.officeId
    return (
      <label key={id} className="rights-task-visibility-office">
        <input type="checkbox" checked={own || officeIds.has(id)} disabled={disabled || own}
          aria-label={division ? `${place.name}, ${division}${own ? ', свой офис' : ''}` : undefined}
          onChange={event => toggle('officeIds', [id], event.currentTarget.checked)} />
        <span>{place.name}</span>
        {own && <span className="rights-task-visibility-base">Свой офис</span>}
      </label>
    )
  }

  return (
    <details className="rights-task-visibility-places" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
      <summary><span className="rights-task-visibility-summary">
        <span>Отделы и офисы</span>
        <span className="muted rights-task-visibility-count" aria-live="polite">
          {additional > 0 ? `Дополнительно ${additional}` : 'Без дополнительных'}
        </span>
      </span></summary>
      <div className="rights-task-visibility-options" role="group" aria-label="Доступ по отделам и офисам">
        {divisions.map(division => {
          const available = division.officeIds.filter(id => lookup.offices.has(id))
          if (available.length === 0) return null
          const checkedCount = available.filter(id => id === user.officeId || officeIds.has(id)).length
          return (
            <div key={division.id}>
              <label>
                <input type="checkbox" checked={checkedCount === available.length}
                  disabled={disabled || available.every(id => id === user.officeId)}
                  ref={input => { if (input) input.indeterminate = checkedCount > 0 && checkedCount < available.length }}
                  onChange={event => toggle('officeIds', available, event.currentTarget.checked)} />
                <span>{division.name} · все офисы</span>
              </label>
              {available.map(id => office(id, division.name))}
            </div>
          )
        })}
        {standaloneOfficeIds.map(id => office(id))}
        {[...lookup.units.values()].map(unit => {
          const own = unit.id === user.unitId
          return (
            <label key={unit.id}>
              <input type="checkbox" checked={own || unitIds.has(unit.id)} disabled={disabled || own}
                onChange={event => toggle('unitIds', [unit.id], event.currentTarget.checked)} />
              <span>{unit.name}</span>
              {own && <span className="rights-task-visibility-base">Свой отдел</span>}
            </label>
          )
        })}
        {lookup.offices.size === 0 && lookup.units.size === 0 && <span className="muted">Нет отделов и офисов</span>}
      </div>
    </details>
  )
}
