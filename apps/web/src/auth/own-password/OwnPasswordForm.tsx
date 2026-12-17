import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { ownPasswordApi, type OwnPasswordClient } from './api'
import { OwnPasswordFlow, type OwnPasswordIssue, type OwnPasswordState } from './flow'
import './own-password.css'

export interface OwnPasswordFormProps {
  userId: string
  onRequireSignIn(reason: 'password-changed' | 'session-ended'): void
  revision?: unknown
  initiallyOpen?: boolean
  client?: OwnPasswordClient
}

export function OwnPasswordForm({ userId, onRequireSignIn, revision, initiallyOpen = false, client = ownPasswordApi }: OwnPasswordFormProps) {
  const host = useRef({ userId, revision, onRequireSignIn })
  host.current = { userId, revision, onRequireSignIn }
  const flow = useMemo(() => new OwnPasswordFlow(client, userId, reason => {
    if (host.current.userId === userId && Object.is(host.current.revision, revision)) host.current.onRequireSignIn(reason)
  }), [client, userId, revision])
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot)
  const [editing, setEditing] = useState(initiallyOpen)
  useLayoutEffect(() => { void flow.open(); return () => flow.close() }, [flow])
  if (state.phase === 'done') return <OwnPasswordResult onSignIn={() => onRequireSignIn('session-ended')} />
  if (state.phase === 'failed' && state.issue?.kind === 'uncertain') return <OwnPasswordUncertain onSignIn={() => onRequireSignIn('session-ended')} onBack={() => { setEditing(false); void flow.load() }} />
  return <section className="card own-password" data-own-password={state.phase}>
    {state.phase === 'loading' && <><h2>Личный пароль</h2><p className="own-password-lead" role="status">Проверяем собственную учётную запись…</p></>}
    {state.phase === 'login' && <><h2>Нужен действующий вход</h2><p className="own-password-lead">Личные сведения скрыты. Войдите снова.</p><button type="button" className="btn btn-primary" onClick={() => onRequireSignIn('session-ended')}>Перейти ко входу</button></>}
    {state.phase === 'forbidden' && <><h2>Пароль не установлен</h2><p className="own-password-lead">Обратитесь к администратору для настройки входа.</p></>}
    {state.phase === 'failed' && <><h2>Не удалось открыть смену пароля</h2><p className="own-password-lead">Проверьте соединение и повторите попытку. Личные сведения скрыты.</p><button type="button" className="btn btn-secondary" onClick={() => void flow.load()}>Повторить</button></>}
    {state.phase === 'form' && !editing && <>
      <h2>Личный пароль</h2><p className="own-password-lead">Изменить пароль для входа в свою учётную запись.</p>
      <p className="own-password-note">{state.status?.totpEnabled ? 'Двухфакторная защита включена. Для смены пароля нужен текущий код или резервный код.' : 'Двухфакторная защита не включена. Для смены пароля нужен текущий пароль.'}</p>
      <button type="button" className="btn btn-secondary" onClick={() => { setEditing(true); void flow.load() }}>Изменить пароль</button>
    </>}
    {state.phase === 'form' && editing && <PasswordFields key={`${userId}:${state.generation}`} state={state} onSubmit={values => void flow.submit(values)} onCancel={() => setEditing(false)} />}
  </section>
}

function PasswordFields({ state, onSubmit, onCancel }: {
  state: OwnPasswordState
  onSubmit(values: Parameters<OwnPasswordFlow['submit']>[0]): void
  onCancel(): void
}) {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [repeatPassword, setRepeatPassword] = useState('')
  const [backup, setBackup] = useState(false)
  const [factor, setFactor] = useState('')
  const retry = useRetry(state.issue)
  const enabled = Boolean(state.status?.totpEnabled)
  function submit(event: FormEvent) {
    event.preventDefault()
    if (state.busy || retry.blocked) return
    onSubmit({ currentPassword, newPassword, repeatPassword, ...(enabled ? { factor: backup ? { recoveryCode: factor.trim() } : { code: factor.trim() } } : {}) })
  }
  return <>
    <h2 className="own-password-form-title">Сменить пароль</h2>
    <p className="own-password-lead">Подтвердите действие текущим паролем{enabled ? ' и кодом из приложения или резервным кодом' : ''}.</p>
    <form className="own-password-form" onSubmit={submit}>
      <label className="own-password-field">Текущий пароль<input id="own-current-password" className="input" type="password" autoComplete="current-password" maxLength={1024} value={currentPassword} disabled={state.busy} onChange={event => setCurrentPassword(event.target.value)} /></label>
      <label className="own-password-field">Новый пароль<input id="own-new-password" className="input" type="password" autoComplete="new-password" maxLength={512} value={newPassword} disabled={state.busy} onChange={event => setNewPassword(event.target.value)} /><small>От 10 до 256 символов. Пароль не должен совпадать с логином.</small></label>
      <label className="own-password-field">Повторите новый пароль<input id="own-repeat-password" className="input" type="password" autoComplete="new-password" maxLength={512} value={repeatPassword} disabled={state.busy} onChange={event => setRepeatPassword(event.target.value)} /></label>
      {enabled && <div className="own-password-factor">
        <label className="own-password-field">{backup ? 'Резервный код' : 'Код из приложения'}<input id="own-password-factor" className="input" type="text" autoComplete="one-time-code" inputMode={backup ? 'text' : 'numeric'} maxLength={backup ? 64 : 6} value={factor} disabled={state.busy} onChange={event => setFactor(event.target.value)} /><small>{backup ? 'Один из сохранённых резервных кодов входа.' : 'Шесть цифр из приложения-аутентификатора.'}</small></label>
        <button type="button" className="link-button" disabled={state.busy} onClick={() => { setBackup(value => !value); setFactor('') }}>{backup ? 'Использовать код из приложения' : 'Использовать резервный код'}</button>
      </div>}
      {state.issue && <p className="own-password-note own-password-error" role="alert">{state.issue.message}{retry.seconds ? ` Повторить через ${retry.seconds} с.` : ''}</p>}
      <p className="own-password-note">После смены пароля потребуется войти заново на этом и остальных устройствах. Двухфакторная защита и личные подключения сохранятся.</p>
      <div className="own-password-actions"><button id="own-password-submit" type="submit" className="btn btn-primary" disabled={state.busy || retry.blocked}>{state.busy ? 'Сохраняем…' : 'Сменить пароль'}</button><button type="button" className="btn btn-secondary" disabled={state.busy} onClick={onCancel}>Отмена</button></div>
    </form>
  </>
}

/** Public outcome for A to keep outside the private Settings/authentication boundary. */
export function OwnPasswordResult({ onSignIn }: { onSignIn(): void }) {
  return <section className="card own-password" data-own-password="done"><div className="own-password-state-heading"><span className="own-password-icon" aria-hidden="true">✓</span><h2>Пароль изменён</h2></div><p className="own-password-lead">Новый пароль сохранён. Для продолжения войдите снова.</p><ul className="own-password-facts"><li>Прежние сеансы, включая долгий вход, завершены. На этом и остальных устройствах нужен новый вход.</li><li>Двухфакторная защита, личная почта и подключения сохранены. Использованный резервный код больше не сработает.</li></ul><button type="button" className="btn btn-primary" onClick={onSignIn}>Перейти ко входу</button></section>
}

function OwnPasswordUncertain({ onSignIn, onBack }: { onSignIn(): void; onBack(): void }) {
  return <section className="card own-password" data-own-password="uncertain"><h2 className="own-password-form-title">Проверьте результат</h2><p className="own-password-lead">Связь прервалась. Не удалось подтвердить, изменился ли пароль.</p><p className="own-password-note">Попробуйте войти с новым паролем. Если он не подходит, используйте прежний пароль или восстановление доступа.</p><div className="own-password-uncertain-actions"><button type="button" className="btn btn-primary" onClick={onSignIn}>Перейти ко входу</button><button type="button" className="link-button" onClick={onBack}>Вернуться к настройкам</button></div></section>
}

function useRetry(issue?: OwnPasswordIssue) {
  const [now, setNow] = useState(Date.now())
  useLayoutEffect(() => {
    setNow(Date.now())
    if (!issue?.retryAt) return
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [issue?.retryAt])
  const seconds = issue?.retryAt ? Math.max(0, Math.ceil((issue.retryAt - now) / 1000)) : 0
  return { seconds, blocked: issue?.kind === 'throttled' && (!issue.retryAt || seconds > 0) }
}
