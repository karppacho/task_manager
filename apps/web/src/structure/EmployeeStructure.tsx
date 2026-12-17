import { useState, type FormEvent } from 'react'
import { EmployeeDivisions, hasRight, type UserDto } from '@task-manager/shared/model'
import { peopleApi } from '../api/server'
import { FormError } from '../api/errors'
import { Editable, Fact } from '../people/CardParts'
import type { Changed } from '../people/EmployeeCard'
import { ErrorNote, useAction } from '../components/ui'
import type { Lookup } from '../workspace'
import { MembershipField } from './DivisionFields'
import { membershipLabel } from './model'
import { HeadsEditor } from './HeadsEditor'
export function EmployeeStructure({
  user,
  lookup,
  canEdit,
  onChanged
}: {
  user: UserDto
  lookup: Lookup
  canEdit: boolean
  onChanged: Changed
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState<EmployeeDivisions>({
    divisionScope: user.divisionScope,
    divisionIds: user.divisionIds
  } as EmployeeDivisions)
  const action = useAction()
  function begin(next: boolean) {
    setValue({ divisionScope: user.divisionScope, divisionIds: user.divisionIds } as EmployeeDivisions)
    setEditing(next)
    action.clear()
  }
  function save(event: FormEvent) {
    event.preventDefault()
    void action.run(async () => {
      const input = EmployeeDivisions.safeParse(value)
      if (!input.success) throw new FormError(input.error.issues[0].message)
      await onChanged(await peopleApi.update(user.id, input.data))
      setEditing(false)
    })
  }
  return (
    <Fact label="Подразделения">
      <Editable
        editing={editing}
        setEditing={begin}
        canEdit={canEdit}
        value={membershipLabel(user, lookup.divisions)}
        form={(
          <form className="card-inline-form" onSubmit={save}>
            <MembershipField value={value} onChange={setValue} divisions={[...lookup.divisions.values()]} />
            <ErrorNote error={action.error} />
            <div className="panel-actions">
              <button className="btn btn-primary btn-sm" disabled={action.busy}>Сохранить</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>Отмена</button>
            </div>
          </form>
        )}
      />
    </Fact>
  )
}

export function EmployeeHeadAssignments({ user, viewer, lookup, onChanged }: {
  user: UserDto
  viewer: UserDto
  lookup: Lookup
  onChanged: Changed
}) {
  const [heads, setHeads] = useState(false)
  const [unit, setUnit] = useState('')
  const assignments = [...lookup.units.values()].filter(item => item.headUserId === user.id).map(item => ({
    unitId: item.id,
    headUserId: user.id
  }))

  return (
    <>
      {assignments.map(row => lookup.units.get(row.unitId)?.name).join(', ') || 'Нет назначений'}
      {!user.disabled && hasRight(viewer, 'manage_units') && (
        <div className="card-inline-form">
          <select className="input" aria-label="Отдел для назначения руководителя" value={unit} onChange={e => setUnit(e.target.value)}>
            <option value="">Выберите отдел…</option>
            {[...lookup.units.values()].map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="button" className="chip" disabled={!unit && assignments.length === 0} onClick={() => setHeads(true)}>Изменить назначения</button>
        </div>
      )}
      {heads && (
        <HeadsEditor
          lookup={lookup}
          initial={unit ? [{ unitId: unit, headUserId: user.id }] : assignments}
          onChanged={() => onChanged()}
          onClose={() => setHeads(false)}
        />
      )}
    </>
  )
}
