import { useState, type FormEvent } from 'react'
import type { EmployeeDivisions } from '@task-manager/shared/model'
import { MembershipField } from '../structure/DivisionFields'
import { CreateUserInput, hasRight, inviteManagerCandidates, personName, type CreateUserResponse, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { peopleApi } from '../api/server'
import { FormError } from '../api/errors'
import { ErrorNote, Field, useAction } from '../components/ui'
import { inviteOfficeAfterManager } from '../admin/placement'
import './people.css'

interface Props {
  workspace: WorkspaceDto
  /** Everyone in the directory, to pick a manager from (those who may). */
  users: UserDto[]
  onCreated: (created: CreateUserResponse) => Promise<void>
  /** Optional guarded entry for the administrative registry; other callers retain the existing API. */
  create?: (input: CreateUserInput) => Promise<CreateUserResponse>
}

/**
 * «Пригласить»: the invitee goes under the inviter, whose department and office the inviter picks for
 * them. Right 2 picks any manager; only the owner may assign «Администратор». The office of the manager fills the
 * empty «Офис» until the inviter picks one by hand.
 */
export function InviteForm({ workspace, users, onCreated, create = peopleApi.invite }: Props) {
  const me = workspace.me
  const picksManager = hasRight(me, 'set_structure')
  const canMakeAdmin = me.role === 'owner'
  const offices = workspace.offices ?? []
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [login, setLogin] = useState('')
  const [unitId, setUnitId] = useState('')
  const [membership, setMembership] = useState<EmployeeDivisions>({ divisionScope: 'unspecified', divisionIds: [] })
  const [jobTitle, setJobTitle] = useState('')
  const [managerId, setManagerId] = useState('')
  // Without right 2 the invitee goes under the inviter, so the office offered is the inviter's own.
  const [officeId, setOfficeId] = useState(picksManager ? '' : (me.officeId ?? ''))
  const [officeTouched, setOfficeTouched] = useState(false)
  const [makeAdmin, setMakeAdmin] = useState(false)
  const action = useAction()
  const managers = inviteManagerCandidates(users)

  function pickManager(id: string) {
    setManagerId(id)
    setOfficeId(inviteOfficeAfterManager({ officeId, touched: officeTouched }, users.find((person) => person.id === id)))
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      if (!firstName.trim() || !lastName.trim()) throw new FormError('Введите имя и фамилию.')
      if (picksManager && !managerId) throw new FormError('Выберите руководителя.')
      const parsed = CreateUserInput.safeParse({
        login,
        firstName,
        lastName,
        jobTitle,
        unitId: unitId || null,
        officeId: officeId || null,
        managerId: picksManager ? managerId : null,
        isAdmin: canMakeAdmin && makeAdmin,
        ...membership,
      })
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      await onCreated(await create(parsed.data))
    })
  }

  return (
    <section className="card form-card">
      <h2 className="form-card-title">Новый сотрудник</h2>
      <form className="form" onSubmit={submit} noValidate>
        {/* Who is invited: one box for a «Помощь» tour to light (short enough to leave room for its hint on a phone). */}
        <div className="invite-who" data-help="people.invite-who">
          <div className="field-row">
            <Field label="Имя">
              <input className="input" maxLength={60} value={firstName} onChange={(e) => setFirstName(e.target.value)} />
            </Field>
            <Field label="Фамилия">
              <input className="input" maxLength={60} value={lastName} onChange={(e) => setLastName(e.target.value)} />
            </Field>
          </div>
          <Field label="Логин" hint="Латиница в нижнем регистре, например member01.">
            <input className="input" autoCapitalize="none" spellCheck={false} maxLength={32} value={login} onChange={(e) => setLogin(e.target.value)} />
          </Field>
        </div>
        <Field label="Роль в компании" hint="Подсказка: человек подтвердит или перепишет её при регистрации.">
          <input className="input" maxLength={120} value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} />
        </Field>
        {picksManager ? (
          <Field label="Личный руководитель">
            <select className="input" value={managerId} onChange={(e) => pickManager(e.target.value)}>
              <option value="">Выберите…</option>
              {managers.map((person) => (
                <option key={person.id} value={person.id}>
                  {personName(person)}
                  {person.jobTitle && ` — ${person.jobTitle}`}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <p className="muted">Руководитель: вы. Сотрудник сразу окажется в вашей ветке.</p>
        )}
        <div className="field-row">
          <Field label="Работает в отделе">
            <select className="input" value={unitId} onChange={(e) => setUnitId(e.target.value)}>
              <option value="">Не указан</option>
              {workspace.units.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Офис" hint="Пока вы не выбрали сами, подставляется офис руководителя.">
            <select
              className="input"
              value={officeId}
              onChange={(e) => {
                setOfficeId(e.target.value)
                setOfficeTouched(true)
              }}
            >
              <option value="">Не указан</option>
              {offices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <MembershipField value={membership} onChange={setMembership} divisions={workspace.divisions} />
        {canMakeAdmin && (
          <label className="check-row">
            <input type="checkbox" checked={makeAdmin} onChange={(e) => setMakeAdmin(e.target.checked)} />
            Администратор — все права: видит все задачи, ведёт сотрудников, отделы и офисы, раздаёт права
          </label>
        )}
        <ErrorNote error={action.error} />
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" data-help="people.invite-submit" disabled={action.busy}>
            {action.busy ? 'Создаём…' : 'Создать и получить ссылку'}
          </button>
        </div>
      </form>
    </section>
  )
}
