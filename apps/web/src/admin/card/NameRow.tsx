import { useState, type FormEvent } from 'react'
import type { UpdateUserInput, UserDto } from '@task-manager/shared/model'
import { FormError } from '../../api/errors'
import { peopleApi } from '../../api/server'
import { ErrorNote, useAction } from '../../components/ui'
import { Editable, Fact } from '../../people/CardParts'
import type { Changed } from '../../people/EmployeeCard'
import { fullName } from '../../workspace'

export interface NameRowProps {
  user: UserDto
  viewer: UserDto
  /** The viewer may change the name (canEditProfile: right 3 or someone above) and the person is not disabled. */
  canEdit: boolean
  onChanged: Changed
}

/** The person’s name on the employee card; whoever may change it gets «Изменить» with a first-name and a last-name field. */
export function NameRow({ user, canEdit, onChanged }: NameRowProps) {
  const [editing, setEditing] = useState(false)
  const [firstName, setFirstName] = useState(user.firstName)
  const [lastName, setLastName] = useState(user.lastName)
  const action = useAction()

  function save(event: FormEvent) {
    event.preventDefault()
    void action.run(async () => {
      // Only what changed goes to the server, so a name kept as it is (an owner with no last name) is never asked for again.
      const patch: UpdateUserInput = {}
      if (firstName.trim() !== user.firstName) patch.firstName = firstName.trim()
      if (lastName.trim() !== user.lastName) patch.lastName = lastName.trim()
      if (patch.firstName === '' || patch.lastName === '') throw new FormError('Введите имя и фамилию.')
      const updated = Object.keys(patch).length > 0 ? await peopleApi.update(user.id, patch) : undefined
      setEditing(false)
      await onChanged(updated)
    })
  }

  return (
    <Fact label="Имя">
      <Editable
        editing={editing}
        setEditing={(next) => {
          setFirstName(user.firstName)
          setLastName(user.lastName)
          action.clear()
          setEditing(next)
        }}
        canEdit={canEdit}
        value={fullName(user)}
        form={
          <form className="card-inline-form" onSubmit={save} noValidate>
            <input className="input" maxLength={60} value={firstName} onChange={(e) => setFirstName(e.target.value)} aria-label="Имя" />
            <input className="input" maxLength={60} value={lastName} onChange={(e) => setLastName(e.target.value)} aria-label="Фамилия" />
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
