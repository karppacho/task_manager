import { useState } from 'react'
import { RIGHTS_CHANGE_MESSAGES, checkUnitRightsChange, type AdminRight, type PlaceDto, type UserDto } from '@task-manager/shared/model'
import { FormError } from '../api/errors'
import { ErrorNote, Sheet, useAction } from '../components/ui'
import { adminApi } from './api'
import { peopleText, sortedPlaces } from './places'
import { grantedText, unitRightRows, unitRightsDiff, unitRightsInput } from './rightsModel'
import type { TabProps } from './tabs'
import { useLoaded } from './useLoaded'
import './admin.css'

/** «Права отделов» (right 10): the eleven checkboxes of each department; everyone in it holds what is ticked. */
export function UnitRightsTab({ viewer, onChanged }: TabProps) {
  const places = useLoaded(adminApi.places)
  const [editing, setEditing] = useState<PlaceDto | null>(null)
  const units = places.data ? sortedPlaces(places.data.units) : null

  return (
    <section className="card admin-block">
      <h2 className="admin-title">Права отделов</h2>
      <p className="muted" data-help="admin.rights-intro">
        Отдел выдаёт отмеченные права всем, кто в нём работает; личная настройка человека сильнее. Права человека — в его карточке.
      </p>
      <ErrorNote error={places.error} />
      {units === null && places.error == null && <p className="muted">Загружаем…</p>}
      {units?.length === 0 && <p className="muted">Отделов пока нет.</p>}
      {units && units.length > 0 && (
        <ul className="admin-list">
          {units.map((unit) => (
            // Every row has the anchor: a tour lights the first one on the screen and only explains its «Права».
            <li key={unit.id} className="admin-row" data-help="admin.unit-row">
              <span className="admin-row-main">
                <span className="admin-row-name">{unit.name}</span>
                <span className="muted">
                  {peopleText(unit.people)} · {grantedText(unit.rights)}
                </span>
              </span>
              <span className="admin-row-actions">
                <button type="button" className="chip" onClick={() => setEditing(unit)}>
                  Права
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <UnitRightsSheet
          unit={editing}
          viewer={viewer}
          onSaved={async () => {
            await Promise.all([places.reload(), onChanged()])
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  )
}

interface SheetProps {
  unit: PlaceDto
  viewer: UserDto
  onSaved: () => Promise<void>
  onClose: () => void
}

/** The department’s eleven checkboxes in a window. The rights the viewer lacks are grey: they can be neither given nor taken away. */
function UnitRightsSheet({ unit, viewer, onSaved, onClose }: SheetProps) {
  const granted = unit.rights ?? []
  const [draft, setDraft] = useState<ReadonlySet<AdminRight>>(() => new Set(granted))
  const action = useAction()
  const rows = unitRightRows(viewer, draft)
  const changed = unitRightsDiff(granted, draft)
  const anyLocked = rows.some((row) => row.locked !== null)

  function toggle(right: AdminRight) {
    const next = new Set(draft)
    if (next.has(right)) next.delete(right)
    else next.add(right)
    setDraft(next)
  }

  async function save() {
    const saved = await action.run(async () => {
      const refusal = checkUnitRightsChange(viewer, changed)
      if (refusal) throw new FormError(RIGHTS_CHANGE_MESSAGES[refusal])
      await adminApi.setUnitRights(unit.id, unitRightsInput(draft))
      await onSaved()
    })
    if (saved) onClose()
  }

  return (
    <Sheet title={`Права: ${unit.name}`} onClose={onClose}>
      <div className="form admin-confirm">
        <p className="muted">
          Отмеченное получает каждый, кто работает в «{unit.name}» ({peopleText(unit.people)}), если у него нет личной настройки этого права.
        </p>
        {anyLocked && <p className="form-notice">Серым — права, которых нет у вас. {RIGHTS_CHANGE_MESSAGES.not_held}</p>}
        <div className="admin-checks" role="group" aria-label={`Права отдела «${unit.name}»`}>
          {rows.map((row) => (
            <label key={row.info.key} className={`check-row admin-check${row.locked ? ' is-locked' : ''}`} title={row.locked ? RIGHTS_CHANGE_MESSAGES[row.locked] : undefined}>
              <input type="checkbox" checked={row.checked} disabled={row.locked !== null || action.busy} onChange={() => toggle(row.info.key)} />
              <span className="admin-check-text">
                <span className="admin-check-label">{row.info.label}</span>
                <span className="muted">{row.info.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <ErrorNote error={action.error} />
        <div className="form-actions">
          <button type="button" className="btn btn-primary" disabled={action.busy || changed.length === 0} onClick={() => void save()}>
            {action.busy ? 'Сохраняем…' : 'Сохранить'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Отмена
          </button>
        </div>
      </div>
    </Sheet>
  )
}
