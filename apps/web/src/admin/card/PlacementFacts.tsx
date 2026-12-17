import { useState, type FormEvent } from 'react'
import type { DirectoryItem, UserDto } from '@task-manager/shared/model'
import { peopleApi } from '../../api/server'
import { ErrorNote, useAction } from '../../components/ui'
import { Editable, Fact } from '../../people/CardParts'
import type { Changed } from '../../people/EmployeeCard'
import type { Lookup } from '../../workspace'
import { officeAddressDetail } from '../../structure/model'

export interface PlacementFactsProps {
  user: UserDto
  viewer: UserDto
  lookup: Lookup
  /** The viewer may move the person between departments and offices (canEditPlacement) and the person is not disabled. */
  canEdit: boolean
  onChanged: Changed
  unitLabel?: string
}

const WORDS = {
  unit: { label: 'Работает в отделе', none: 'Не указан' },
  office: { label: 'Офис', none: 'Не указан' },
} as const

/**
 * «Отдел» and «Офис» of the employee card. Whoever may place the person gets «Изменить» on each: a choice among the
 * company’s departments (or offices) and «Нет». The two are independent: a department does not bring an office with it.
 */
export function PlacementFacts({ user, lookup, canEdit, onChanged, unitLabel }: PlacementFactsProps) {
  return (
    <>
      <PlaceFact kind="unit" user={user} items={lookup.units} canEdit={canEdit} onChanged={onChanged} label={unitLabel} />
      <PlaceFact kind="office" user={user} items={lookup.offices} canEdit={canEdit} onChanged={onChanged} />
    </>
  )
}

interface PlaceFactProps {
  kind: 'unit' | 'office'
  user: UserDto
  items: ReadonlyMap<string, DirectoryItem & { address?: string | null }>
  canEdit: boolean
  onChanged: Changed
  label?: string
}

function PlaceFact({ kind, user, items, canEdit, onChanged, label }: PlaceFactProps) {
  const words = WORDS[kind]
  const current = (kind === 'unit' ? user.unitId : user.officeId) ?? null
  const currentName = current ? items.get(current)?.name : undefined
  const address = kind === 'office' && current ? officeAddressDetail(items.get(current)) : null
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(current ?? '')
  const action = useAction()
  const options = [...items.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'))

  // Nothing to say and nothing to change: the row is left out, as before.
  if (!canEdit && !currentName) return null

  function save(event: FormEvent) {
    event.preventDefault()
    void action.run(async () => {
      const next = value || null
      const patch = kind === 'unit' ? { unitId: next } : { officeId: next }
      const updated = next !== current ? await peopleApi.update(user.id, patch) : undefined
      setEditing(false)
      await onChanged(updated)
    })
  }

  return (
    <Fact label={label ?? words.label}>
      <Editable
        editing={editing}
        setEditing={(next) => {
          setValue(current ?? '')
          action.clear()
          setEditing(next)
        }}
        canEdit={canEdit}
        value={currentName ? <span>{currentName}{address && <span className="muted"> · {address}</span>}</span> : <span className="muted">{words.none}</span>}
        form={
          <form className="card-inline-form" onSubmit={save} noValidate>
            {/* The row's label already names it (one label, decision 30.10), as with «Роль в компании». */}
            <select className="input" value={value} onChange={(e) => setValue(e.target.value)} aria-label={words.label}>
              <option value="">Нет</option>
              {options.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}{kind === 'office' && officeAddressDetail(item) ? ` · ${officeAddressDetail(item)}` : ''}
                </option>
              ))}
            </select>
            <ErrorNote error={action.error} />
            <div className="panel-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
                Сохранить
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
                Отмена
              </button>
            </div>
          </form>
        }
      />
    </Fact>
  )
}
