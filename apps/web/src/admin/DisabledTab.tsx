import { useState } from 'react'
import { ErrorNote } from '../components/ui'
import { Avatar } from '../components/TaskParts'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { byName, fullName } from '../workspace'
import { adminApi } from './api'
import { adminActionsFor } from './card/actions'
import type { TabProps } from './tabs'
import './admin.css'

/** «Отключённые» (right 4): the disabled accounts with «Вернуть». The server refuses with its own text when the manager is disabled too. */
export function DisabledTab({ lookup, viewer, onChanged }: TabProps) {
  const openEmployee = useOpenEmployee()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [failed, setFailed] = useState<{ id: string; error: unknown } | null>(null)
  const people = [...lookup.users.values()].filter((user) => user.disabled).sort(byName)

  async function unblock(userId: string) {
    setBusyId(userId)
    setFailed(null)
    try {
      await adminApi.unblock(userId)
      await onChanged()
    } catch (error) {
      setFailed({ id: userId, error })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="card admin-block">
      <h2 className="admin-title">
        Отключённые<span className="muted"> · {people.length}</span>
      </h2>
      <p className="muted" data-help="admin.disabled-intro">
        Вернуть учётку можно сразу: пароль и код из приложения прежние, а Telegram и нейросети придётся подключить заново. Если руководитель сотрудника тоже
        отключён, сначала верните его или переведите сотрудника к другому.
      </p>
      {people.length === 0 && <p className="muted">Отключённых сотрудников нет.</p>}
      {people.length > 0 && (
        <ul className="admin-list">
          {people.map((user) => {
            const manager = user.managerId ? lookup.users.get(user.managerId) : undefined
            const mayReturn = adminActionsFor(viewer, user).unblock
            return (
              // Every row has the anchor: a tour lights the first one on the screen and only explains «Вернуть».
              <li key={user.id} className="admin-row admin-person" data-help="admin.disabled-row">
                <Avatar user={user} />
                <span className="admin-row-main">
                  <button type="button" className="link-button admin-row-name" onClick={() => openEmployee(user.id)}>
                    {fullName(user)}
                  </button>
                  <span className="muted">{user.jobTitle || 'Роль не указана'}</span>
                  {manager && (
                    <span className="muted">
                      Руководитель: {fullName(manager)}
                      {manager.disabled && ' (отключён)'}
                    </span>
                  )}
                </span>
                {mayReturn && (
                  <span className="admin-row-actions">
                    <button type="button" className="chip" disabled={busyId !== null} onClick={() => void unblock(user.id)}>
                      {busyId === user.id ? 'Возвращаем…' : 'Вернуть'}
                    </button>
                  </span>
                )}
                {failed?.id === user.id && (
                  <div className="admin-row-note">
                    <ErrorNote error={failed.error} />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
