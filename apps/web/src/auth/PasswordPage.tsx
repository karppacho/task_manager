import { useEffect, useState, type FormEvent } from 'react'
import { TotpCode, type ChangePasswordInput, type MeResponse, type PasswordLinkInfo, type UserDto } from '@task-manager/shared/model'
import { serverApi } from '../api'
import { FormError, errorCode, errorMessage } from '../api/errors'
import { CheckPageButton, ErrorNote, Field, useAction } from '../components/ui'
import { AuthShell } from './AuthShell'
import { MIN_PASSWORD, localPasswordProblem } from './passwordRules'

// The page of «Новый пароль» (/password/<token>): an administrator gave the link to someone who forgot the password. They set a new
// one and prove it is them with the current code from the app (or a recovery code); the app, the codes, Telegram and the assistants
// stay, and the other devices have to sign in again.

type State =
  | { kind: 'loading' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'dead' }
  | { kind: 'form'; info: PasswordLinkInfo }
  | { kind: 'done'; me: UserDto }

interface Props {
  token: string
  /** After «Открыть задачи»; the session cookie is already set. */
  onDone: (me: UserDto) => void
}

/** The link is spent, expired, replaced or burned by wrong codes (410): all the same to the person — ask for a new one. */
const isGone = (error: unknown) => errorCode(error) === 'invite_invalid' || errorCode(error) === 'not_found'

export function PasswordPage({ token, onDone }: Props) {
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let ignore = false
    serverApi.passwordLink(token).then(
      (info) => !ignore && setState({ kind: 'form', info }),
      (error: unknown) => !ignore && setState(isGone(error) ? { kind: 'dead' } : { kind: 'failed', error }),
    )
    return () => {
      ignore = true
    }
  }, [token, attempt])

  if (state.kind === 'loading') {
    return (
      <AuthShell title="Новый пароль">
        <p className="muted">Загружаем…</p>
      </AuthShell>
    )
  }

  if (state.kind === 'dead') {
    return (
      <AuthShell title="Ссылка не действует">
        <div className="error-note" role="alert">
          <p>Эта ссылка больше не действует: она устарела, уже использована или код ввели неверно слишком много раз.</p>
          <p>Попросите администратора выдать новую.</p>
        </div>
      </AuthShell>
    )
  }

  if (state.kind === 'failed') {
    return (
      <AuthShell title="Новый пароль">
        <div className="error-note" role="alert">
          <p>{errorMessage(state.error)}</p>
        </div>
        {/* The service worker answers this address from its cache, so «Повторить» alone never gets past a check page. */}
        <CheckPageButton error={state.error} className="btn btn-primary" />
        <button type="button" className="btn btn-secondary" onClick={() => setAttempt(attempt + 1)}>
          Повторить
        </button>
      </AuthShell>
    )
  }

  if (state.kind === 'done') {
    return (
      <AuthShell
        title="Пароль изменён"
        lead="Вы вошли на этом устройстве. На остальных устройствах придётся войти заново — уже с новым паролем."
      >
        <button type="button" className="btn btn-primary btn-block" onClick={() => onDone(state.me)}>
          Открыть задачи
        </button>
      </AuthShell>
    )
  }

  return <PasswordForm token={token} info={state.info} onChanged={({ me }) => setState({ kind: 'done', me })} onGone={() => setState({ kind: 'dead' })} />
}

interface FormProps {
  token: string
  info: PasswordLinkInfo
  onChanged: (result: MeResponse) => void
  onGone: () => void
}

function PasswordForm({ token, info, onChanged, onGone }: FormProps) {
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [code, setCode] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const action = useAction()

  function submit(e: FormEvent) {
    e.preventDefault()
    const mistake = localPasswordProblem(password, repeat, info.login)
    setProblem(mistake)
    if (mistake) return
    void action.run(async () => {
      const value = code.trim()
      let input: ChangePasswordInput
      if (useRecovery) {
        if (!value) throw new FormError('Введите резервный код.')
        input = { password, recoveryCode: value }
      } else {
        const parsed = TotpCode.safeParse(value)
        if (!parsed.success) throw new FormError('Код из приложения — 6 цифр.')
        input = { password, code: parsed.data }
      }
      try {
        onChanged(await serverApi.changePassword(token, input))
      } catch (error) {
        // The link died under the form (the fifth wrong code, a new link, a reset): nothing more to type into.
        if (isGone(error)) onGone()
        throw error
      }
    })
  }

  return (
    <AuthShell
      title={`${info.firstName}, новый пароль`}
      lead={
        <>
          Ваш логин — <b className="mono-inline">{info.login}</b>. Задайте новый пароль и подтвердите его кодом из приложения: без кода пароль не
          изменится.
        </>
      }
    >
      <form className="form" onSubmit={submit} noValidate>
        <Field label="Новый пароль" hint={`Не короче ${MIN_PASSWORD} символов и не совпадает с логином.`}>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label="Повторите пароль">
          <input className="input" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
        </Field>
        {useRecovery ? (
          <Field label="Резервный код" hint="Один из кодов, которые вы сохранили при первом входе. Каждый работает один раз.">
            <input className="input mono-input" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
        ) : (
          <Field label="Код из приложения — 6 цифр" hint="Яндекс Ключ, Google Authenticator или другое приложение, в котором вы настроили вход с кодом.">
            <input
              className="input code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            />
          </Field>
        )}
        {problem && (
          <div className="error-note" role="alert">
            <p>{problem}</p>
          </div>
        )}
        <ErrorNote error={action.error} />
        <button type="submit" className="btn btn-primary btn-block" disabled={action.busy}>
          {action.busy ? 'Сохраняем…' : 'Сменить пароль'}
        </button>
        <div className="form-links">
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setUseRecovery(!useRecovery)
              setCode('')
              action.clear()
            }}
          >
            {useRecovery ? 'Ввести код из приложения' : 'Использовать резервный код'}
          </button>
        </div>
      </form>
    </AuthShell>
  )
}
