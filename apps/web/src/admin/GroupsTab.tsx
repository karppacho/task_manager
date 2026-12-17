import { useState } from 'react'
import type { AdminGroupDto } from '@task-manager/shared/model'
import { ErrorNote, useAction } from '../components/ui'
import { fullName, findUser, type Lookup } from '../workspace'
import { adminApi } from './api'
import { ConfirmSheet } from './ConfirmSheet'
import { membersText } from './places'
import type { TabProps } from './tabs'
import { useLoaded } from './useLoaded'
import './admin.css'

const formatDate = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' })

/** The creator as the list names them; a person who left the directory is told apart from a group nobody made. */
const creatorName = (group: AdminGroupDto, lookup: Lookup) => (group.creatorId ? fullName(findUser(lookup, group.creatorId)) : 'не указан')

/**
 * «Группы» (right 8): every group of the company by its title, creator and number of members — never its messages or members — with
 * «Удалить», and the deleted ones with «Восстановить».
 */
export function GroupsTab({ lookup }: TabProps) {
  const groups = useLoaded(async () => {
    const [all, deleted] = await Promise.all([adminApi.chats(), adminApi.deletedChats()])
    return { live: all.filter((group) => group.deletedAt === null), deleted }
  })
  const [deleting, setDeleting] = useState<AdminGroupDto | null>(null)
  const restoring = useAction()

  async function restore(group: AdminGroupDto) {
    await restoring.run(async () => {
      await adminApi.restoreChat(group.id)
      await groups.reload()
    })
  }

  const live = groups.data?.live ?? null
  const deleted = groups.data?.deleted ?? null
  return (
    <div className="admin-groups">
      <ErrorNote error={groups.error} />
      <section className="card admin-block" aria-label="Группы">
        <h2 className="admin-title">
          Группы<span className="muted"> · {live?.length ?? 0}</span>
        </h2>
        <p className="muted" data-help="admin.groups-intro">
          Здесь видно только саму группу: название, создателя и число участников. Переписка и состав недоступны.
        </p>
        {live === null && groups.error == null && <p className="muted">Загружаем…</p>}
        {live?.length === 0 && <p className="muted">Групп пока нет.</p>}
        {live && live.length > 0 && (
          <ul className="admin-list">
            {live.map((group) => (
              // Every row has the anchor: a tour lights the first one on the screen and only explains «Удалить».
              <li key={group.id} className="admin-row" data-help="admin.group-row">
                <span className="admin-row-main">
                  <span className="admin-row-name">{group.title || 'Без названия'}</span>
                  <span className="muted">
                    Создатель: {creatorName(group, lookup)} · {membersText(group.members)}
                  </span>
                </span>
                <span className="admin-row-actions">
                  <button type="button" className="chip chip-danger" onClick={() => setDeleting(group)}>
                    Удалить
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card admin-block" aria-label="Удалённые группы">
        <h2 className="admin-title" data-help="admin.groups-deleted">
          Удалённые<span className="muted"> · {deleted?.length ?? 0}</span>
        </h2>
        <ErrorNote error={restoring.error} />
        {deleted === null && groups.error == null && <p className="muted">Загружаем…</p>}
        {deleted?.length === 0 && <p className="muted">Удалённых групп нет.</p>}
        {deleted && deleted.length > 0 && (
          <ul className="admin-list">
            {deleted.map((group) => (
              <li key={group.id} className="admin-row">
                <span className="admin-row-main">
                  <span className="admin-row-name">{group.title || 'Без названия'}</span>
                  <span className="muted">
                    Создатель: {creatorName(group, lookup)} · {membersText(group.members)}
                    {group.deletedAt && ` · удалена ${formatDate(group.deletedAt)}`}
                  </span>
                </span>
                <span className="admin-row-actions">
                  <button type="button" className="chip" disabled={restoring.busy} onClick={() => void restore(group)}>
                    Восстановить
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {deleting && <DeleteGroup group={deleting} onDeleted={groups.reload} onClose={() => setDeleting(null)} />}
    </div>
  )
}

function DeleteGroup({ group, onDeleted, onClose }: { group: AdminGroupDto; onDeleted: () => Promise<void>; onClose: () => void }) {
  const action = useAction()

  async function confirm() {
    const done = await action.run(async () => {
      await adminApi.removeChat(group.id)
      await onDeleted()
    })
    if (done) onClose()
  }

  return (
    <ConfirmSheet title={`Удалить группу «${group.title}»?`} confirmLabel="Удалить" danger busy={action.busy} error={action.error} onConfirm={() => void confirm()} onClose={onClose}>
      <p>Участники потеряют доступ к группе. Переписка не удаляется: группу можно восстановить в списке «Удалённые» на этой же вкладке.</p>
    </ConfirmSheet>
  )
}
