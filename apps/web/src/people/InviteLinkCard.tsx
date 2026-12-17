import type { InviteLinkResponse, UserDto } from '@task-manager/shared/model'
import type { Ref } from 'react'
import { fullName } from '../workspace'
import { CopyButton, formatMoment } from '../components/ui'
import './people.css'

export interface IssuedInvite {
  user: UserDto
  link: InviteLinkResponse
  /** 'password' — the link of «Новый пароль» for someone who forgot the password; absent — an invitation. */
  kind?: 'password'
}

/** The one-time link to hand over after an invite, a reissue or «Новый пароль»; works once. */
export function InviteLinkCard({ invite, onClose, inputRef }: { invite: IssuedInvite; onClose: () => void; inputRef?: Ref<HTMLInputElement> }) {
  const password = invite.kind === 'password'
  const label = password ? 'Ссылка для нового пароля' : 'Ссылка-приглашение'
  return (
    <section className="card invite-card" aria-live="polite">
      <div className="invite-card-head">
        {/* «Новый пароль: Анна Белова» — the name is not declined, so it does not follow «для». */}
        <h2>{password ? `Новый пароль: ${fullName(invite.user)}` : `Ссылка-приглашение для ${fullName(invite.user)}`}</h2>
        <button type="button" className="panel-close" aria-label="Скрыть" onClick={onClose}>
          ✕
        </button>
      </div>
      {password ? (
        <p className="muted">
          Ссылка действует 72 часа — до {formatMoment(invite.link.expiresAt)}, сработает один раз. Отправьте её лично. По ссылке человек задаст новый
          пароль и подтвердит его кодом из приложения (или резервным кодом), так что телефон должен быть под рукой. После пяти неверных кодов
          ссылка перестанет работать.
        </p>
      ) : (
        <p className="muted">
          Отправьте её лично. По ссылке человек укажет свою роль, задаст пароль и подключит код из приложения. Действует до{' '}
          {formatMoment(invite.link.expiresAt)}, сработает один раз.
        </p>
      )}
      <div className="secret">
        <input ref={inputRef} className="input mono-input" readOnly value={invite.link.inviteUrl} onFocus={(e) => e.target.select()} aria-label={label} />
        <CopyButton text={invite.link.inviteUrl} />
      </div>
    </section>
  )
}
