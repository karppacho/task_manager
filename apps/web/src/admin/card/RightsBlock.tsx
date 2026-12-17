import { useEffect, useState } from 'react'
import { RIGHTS_CHANGE_MESSAGES, checkRightsChange, hasRight, type PersonRightsDto, type UserDto } from '@task-manager/shared/model'
import { Fold } from '../../components/Fold'
import { ErrorNote, useAction } from '../../components/ui'
import type { Changed } from '../../people/EmployeeCard'
import type { Lookup } from '../../workspace'
import { adminApi } from '../api'
import {
  draftFrom,
  hasRightsChanges,
  personalCount,
  rightRows,
  rightsInput,
  rightsTarget,
  unitChoiceLabel,
  wholeLock,
  type RightChoice,
  type RightsDraft,
} from '../rightsModel'
import { useLoaded } from '../useLoaded'
import { AdminFlagSheet } from './AdminFlagSheet'
import { TaskVisibilityRight } from './TaskVisibilityRight'
import '../admin.css'

export interface RightsBlockProps {
  user: UserDto
  viewer: UserDto
  lookup: Lookup
  onChanged: Changed
}

const CHOICES: readonly RightChoice[] = ['yes', 'no', 'unit']

/**
 * The person's administrator rights and task visibility. Choices restricted by the shared permission rules are grey.
 * The block starts folded (decision 30.10): the rights are asked for at the first unfolding.
 */
export function RightsBlock({ user, viewer, lookup, onChanged }: RightsBlockProps) {
  const isReport = lookup.org.isBelow(user.id, viewer.id)
  if (!isReport && !hasRight(viewer, 'grant_rights')) return null
  if (user.role === 'owner') {
    return (
      <section className="panel-section rights-block">
        <Fold key={user.id} title="Права администратора">
          <p className="muted rights-lock">{RIGHTS_CHANGE_MESSAGES.owner}</p>
        </Fold>
      </section>
    )
  }
  // Another person's card starts folded again.
  return <FoldedRights key={user.id} user={user} viewer={viewer} lookup={lookup} isReport={isReport} onChanged={onChanged} />
}

/** The fold of a person's rights; folded, it says whether choices made inside are not saved yet. */
type ScopedRightsProps = RightsBlockProps & { isReport: boolean }

function FoldedRights({ user, viewer, lookup, isReport, onChanged }: ScopedRightsProps) {
  const [dirty, setDirty] = useState(false)
  return (
    <section className="panel-section rights-block">
      <Fold title="Права администратора" summary={dirty ? <span className="rights-unsaved">Есть несохранённые изменения</span> : undefined}>
        {/* A change of «Администратор» or of the department changes what the person holds: the block starts over and asks again. */}
        <PersonRights key={`${user.isAdmin}:${user.unitId ?? ''}`} user={user} viewer={viewer} lookup={lookup} isReport={isReport} onChanged={onChanged} onDirty={setDirty} />
      </Fold>
    </section>
  )
}

interface PersonRightsProps extends ScopedRightsProps {
  onDirty: (dirty: boolean) => void
}

function PersonRights({ user, viewer, lookup, isReport, onChanged, onDirty }: PersonRightsProps) {
  const rights = useLoaded(() => adminApi.personRights(user.id))
  const [edits, setEdits] = useState<Partial<RightsDraft>>({})
  const [askingAdmin, setAskingAdmin] = useState(false)
  const action = useAction()
  const dto = rights.data
  const rows = dto ? rightRows(dto, viewer, user, isReport) : null
  const dirty = rows !== null && hasRightsChanges(rows, { ...draftFrom(rows), ...edits })
  useEffect(() => onDirty(dirty), [dirty, onDirty])

  return (
    <>
      <ErrorNote error={rights.error} />
      {rights.error != null && (
        <div className="panel-actions">
          <button type="button" className="chip" onClick={() => void rights.reload()}>
            Повторить
          </button>
        </div>
      )}
      {!dto && rights.error == null && <p className="muted">Загружаем права…</p>}
      {dto && (
        <PersonRightsBody
          dto={dto}
          isReport={isReport}
          user={user}
          viewer={viewer}
          lookup={lookup}
          edits={edits}
          setEdits={setEdits}
          action={action}
          askAdmin={() => setAskingAdmin(true)}
          save={async (draft) => {
            await action.run(async () => {
              const rows = rightRows(dto, viewer, user, isReport)
              await adminApi.setPersonRights(user.id, rightsInput(rows, draft))
              // The rights are read again; the choices stay on screen until the new answer is in, so nothing blinks back.
              await rights.reload()
              setEdits({})
              await onChanged()
            })
          }}
        />
      )}
      {askingAdmin && dto && (
        <AdminFlagSheet user={user} personal={personalCount(dto.personal)} onSaved={onChanged} onClose={() => setAskingAdmin(false)} />
      )}
    </>
  )
}

interface PersonRightsBodyProps {
  isReport: boolean
  dto: PersonRightsDto
  user: UserDto
  viewer: UserDto
  lookup: Lookup
  edits: Partial<RightsDraft>
  setEdits: (edits: Partial<RightsDraft>) => void
  action: ReturnType<typeof useAction>
  askAdmin: () => void
  save: (draft: RightsDraft) => Promise<void>
}

function PersonRightsBody({ dto, user, viewer, lookup, isReport, edits, setEdits, action, askAdmin, save }: PersonRightsBodyProps) {
  const rows = rightRows(dto, viewer, user, isReport)
  const draft: RightsDraft = { ...draftFrom(rows), ...edits }
  const dirty = hasRightsChanges(rows, draft)
  const whole = wholeLock(dto, viewer, user, isReport)
  // The switch is for an administrator or the owner, and only where the rules of handing out rights allow it; not for a disabled
  // account (the actions block offers it for no one disabled either).
  const mayToggleAdmin = !user.disabled && checkRightsChange(viewer, rightsTarget(dto, user), { admin: !dto.isAdmin }) === null
  const anyNotHeld = rows.some((row) => row.locked === 'not_held')

  return (
    <>
      {mayToggleAdmin && (
        <label className="check-row rights-admin">
          <input type="checkbox" checked={dto.isAdmin} disabled={action.busy} onChange={askAdmin} />
          <span>
            <strong>Администратор</strong> — все права сразу; личных галочек у него нет.
          </span>
        </label>
      )}

      {dto.isAdmin ? (
        <p className="muted rights-lock">Это администратор: у него включены все права.</p>
      ) : (
        <>
          {whole && <p className="form-notice rights-lock">{RIGHTS_CHANGE_MESSAGES[whole]}</p>}
          {!whole && anyNotHeld && <p className="form-notice rights-lock">Серым — права, которых нет у вас. {RIGHTS_CHANGE_MESSAGES.not_held}</p>}
          <ul className="rights-list">
            {rows.map((row) => {
              if (row.key === 'see_all_tasks') {
                return (
                  <li key={row.key} className={`rights-row rights-task-visibility${row.locked ? ' is-locked' : ''}`}>
                    <TaskVisibilityRight value={draft.see_all_tasks} fromUnit={row.fromUnit} locked={row.locked}
                      disabled={row.locked !== null || action.busy} lookup={lookup} user={user}
                      onChange={value => setEdits({ ...edits, see_all_tasks: value })} />
                  </li>
                )
              }
              const chosen = draft[row.key]
              return (
                <li key={row.key} className={`rights-row${row.locked ? ' is-locked' : ''}`}>
                  <span className="rights-title">{row.info.label}</span>
                  <span className="muted rights-hint">{row.info.hint}</span>
                  <div className="rights-choices" role="radiogroup" aria-label={row.info.label}>
                    {CHOICES.map((choice) => (
                      <button
                        key={choice}
                        type="button"
                        role="radio"
                        aria-checked={chosen === choice}
                        className={`chip${chosen === choice ? ' is-active' : ''}`}
                        disabled={row.locked !== null || action.busy}
                        title={row.locked ? RIGHTS_CHANGE_MESSAGES[row.locked] : undefined}
                        onClick={() => setEdits({ ...edits, [row.key]: choice })}
                      >
                        {choice === 'yes' ? 'Да' : choice === 'no' ? 'Нет' : unitChoiceLabel(row)}
                      </button>
                    ))}
                  </div>
                </li>
              )
            })}
          </ul>
          <ErrorNote error={action.error} />
          {(dirty || action.busy) && (
            <div className="panel-actions">
              <button type="button" className="btn btn-primary btn-sm" disabled={action.busy || !dirty} onClick={() => void save(draft)}>
                {action.busy ? 'Сохраняем…' : 'Сохранить права'}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" disabled={action.busy} onClick={() => setEdits({})}>
                Сбросить
              </button>
            </div>
          )}
        </>
      )}
    </>
  )
}
