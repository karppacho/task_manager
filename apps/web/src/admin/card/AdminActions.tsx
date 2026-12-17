import { useState } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { peopleApi } from '../../api/server'
import { ErrorNote, useAction } from '../../components/ui'
import type { IssuedInvite } from '../../people/InviteLinkCard'
import { fullName } from '../../workspace'
import { adminApi } from '../api'
import { ConfirmSheet } from '../ConfirmSheet'
import type { Changed } from '../../people/EmployeeCard'
import { AdminFlagSheet } from './AdminFlagSheet'
import { PASSWORD_NOTE, RESET_WARNING, adminActionsFor } from './actions'
import { DEMO } from '../../api'
import { mayOfferOwnership, type OwnershipClient } from '../ownershipFlow'
import { OwnershipSheet } from '../OwnershipSheet'
import '../admin.css'

export interface AdminActionsProps {
  user: UserDto
  viewer: UserDto
  /** The account has a password and a code from the app (EmployeeCardDto.signInSet): «Новый пароль» applies to it. */
  signInSet: boolean
  activeReports: number
  isReport?: boolean
  onChanged: Changed
  onInvite: (invite: IssuedInvite | null) => void
  onReset: () => Promise<void>
  ownershipClient?: OwnershipClient
  /** The profile keeps this operation mounted when its card refreshes. Standalone consumers retain the local sheet. */
  onOwnership?: (user: UserDto, viewer: UserDto) => void
}

type Asking = 'admin' | 'access' | 'password' | 'disable' | 'ownership'

/**
 * «Действия администратора» of the card: «Администратор», «Сбросить вход» (the account was signed into) or «Новая ссылка-приглашение»
 * (not yet), «Новый пароль» (forgot the password, has the code from the app), «Отключить», and «Вернуть» for a disabled person.
 * Which of them the viewer gets is adminActionsFor (the shared rules); each asks first, in a window. Empty for the viewer who gets none.
 */
export function AdminActions({ user, viewer, signInSet, activeReports, isReport, onChanged, onInvite, onReset, ownershipClient, onOwnership }: AdminActionsProps) {
  const action = useAction()
  const [asking, setAsking] = useState<Asking | null>(null)
  const name = fullName(user)
  const can = adminActionsFor(viewer, user, signInSet, isReport)
  const canTransfer = !DEMO && mayOfferOwnership(viewer, user)

  function close() {
    action.clear()
    setAsking(null)
  }

  /** Runs a confirmed action; the window closes when it went through and stays, with the server’s text, when it did not. */
  async function confirmed(work: () => Promise<void>) {
    if (await action.run(work)) setAsking(null)
  }

  const reissue = () =>
    confirmed(async () => {
      if (can.access === 'reset') await onReset()
      else {
        onInvite({ user, link: await peopleApi.reinvite(user.id) })
        await onChanged()
      }
    })

  // Nothing about the person changes when the link is made, so the card is not reloaded: the link card above shows it.
  const passwordLink = () =>
    confirmed(async () => {
      onInvite({ user, link: await peopleApi.passwordLink(user.id), kind: 'password' })
    })

  const disable = () =>
    confirmed(async () => {
      await onChanged(await peopleApi.disable(user.id))
    })

  const unblock = () =>
    void action.run(async () => {
      await onChanged(await adminApi.unblock(user.id))
    })

  if (!(can.setAdmin || can.access || can.password || can.disable || can.unblock || canTransfer || asking === 'ownership')) return null
  const reset = can.access === 'reset'
  return (
    <section className="panel-section">
      <h3 className="card-subtitle">Действия администратора</h3>
      <div className="panel-actions">
        {canTransfer && <button type="button" className="chip chip-danger" disabled={action.busy} onClick={() => onOwnership ? onOwnership(user, viewer) : setAsking('ownership')}>Передать роль собственника</button>}
        {can.setAdmin && (
          <button type="button" className="chip" disabled={action.busy} onClick={() => setAsking('admin')}>
            {user.isAdmin ? 'Снять права администратора' : 'Сделать администратором'}
          </button>
        )}
        {can.access && (
          <button type="button" className="chip" disabled={action.busy} onClick={() => setAsking('access')}>
            {reset ? 'Сбросить вход' : 'Новая ссылка-приглашение'}
          </button>
        )}
        {can.password && (
          <button type="button" className="chip" disabled={action.busy} onClick={() => setAsking('password')}>
            Новый пароль
          </button>
        )}
        {can.disable && (
          <button type="button" className="chip chip-danger" disabled={action.busy || activeReports > 0} onClick={() => setAsking('disable')}>
            Отключить
          </button>
        )}
        {can.unblock && (
          <button type="button" className="chip" disabled={action.busy} onClick={unblock}>
            {action.busy ? 'Возвращаем…' : 'Вернуть'}
          </button>
        )}
      </div>
      {can.disable && activeReports > 0 && <p className="muted">Отключить можно, когда подчинённых не останется: переведите их к другому руководителю.</p>}
      {can.unblock && <p className="muted">Пароль и код из приложения прежние; Telegram и нейросети придётся подключить заново. Если руководитель отключён, сначала верните его.</p>}
      {asking === null && <ErrorNote error={action.error} />}

      {asking === 'admin' && <AdminFlagSheet user={user} personal={null} onSaved={onChanged} onClose={close} />}
      {asking === 'ownership' && <OwnershipSheet user={user} viewer={viewer} onChanged={() => onChanged()} onClose={close} client={ownershipClient} />}
      {asking === 'access' && (
        <ConfirmSheet
          title={reset ? 'Сбросить вход?' : 'Новая ссылка-приглашение?'}
          confirmLabel={reset ? 'Сбросить вход' : 'Создать ссылку'}
          danger={reset}
          busy={action.busy}
          error={action.error}
          onConfirm={() => void reissue()}
          onClose={close}
        >
          {reset ? (
            <p>
              {name}: {RESET_WARNING}
            </p>
          ) : (
            <>
              <p>Для {name} будет создана новая ссылка-приглашение. Прежняя перестанет работать.</p>
              <p className="muted">Если пароль и код из приложения уже были заданы, они перестанут работать, а Telegram и нейросети отключатся.</p>
            </>
          )}
        </ConfirmSheet>
      )}
      {asking === 'password' && (
        <ConfirmSheet title="Новый пароль?" confirmLabel="Создать ссылку" busy={action.busy} error={action.error} onConfirm={() => void passwordLink()} onClose={close}>
          <p>Для {name} будет создана одноразовая ссылка для нового пароля на 72 часа. Прежняя ссылка, если была, перестанет работать.</p>
          <p className="muted">По ссылке сотрудник задаст новый пароль и подтвердит его кодом из приложения (или резервным кодом). {PASSWORD_NOTE}</p>
        </ConfirmSheet>
      )}
      {asking === 'disable' && (
        <ConfirmSheet title={`Отключить ${name}?`} confirmLabel="Отключить" danger busy={action.busy} error={action.error} onConfirm={() => void disable()} onClose={close}>
          <p>Сотрудник сразу выйдет на всех устройствах и больше не сможет войти. Telegram, уведомления и подключённые нейросети будут отключены.</p>
          <p className="muted">Вернуть учётку можно позже: пароль и код прежние, но Telegram и нейросети придётся подключить заново.</p>
        </ConfirmSheet>
      )}
    </section>
  )
}
