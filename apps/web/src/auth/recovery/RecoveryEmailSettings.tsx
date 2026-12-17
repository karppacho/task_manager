import { useMemo, useState, useSyncExternalStore, type FormEvent } from 'react'
import { RecoveryEmailAddress } from '@task-manager/shared/model'
import { Field, formatMoment } from '../../components/ui'
import { recoveryApi, type RecoveryClient } from './api'
import { RecoveryEmailFlow } from './flow'
import { AdminHelp, currentFactor, FactorFields, IssueNote, Notice, useFlow, useRetry } from './ui'
import './recovery.css'

export interface RecoveryEmailSettingsProps {
  userId: string; onRequireSignIn?(): void; revision?: unknown; client?: RecoveryClient
}
export function RecoveryEmailSettings({ userId, onRequireSignIn, revision, client = recoveryApi }: RecoveryEmailSettingsProps) {
  const flow = useMemo(() => new RecoveryEmailFlow(client, userId), [client, userId, revision])
  const state = useFlow(flow)
  const retry = useRetry(state.issue)
  return (
    <section className="card recovery-settings" data-recovery="settings" data-state={state.phase === 'login' ? 'auth' : state.phase} aria-label="Восстановление доступа">
      <header>
        <h2>Восстановление доступа</h2>
        <p className="recovery-profile-lead">Личная почта для восстановления пароля.</p>
      </header>
      <p className="recovery-private"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="3" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>Видна только вам. Отдельно от контактного email.</p>
      {state.phase === 'loading' && <p className="muted" role="status">Проверяем доступ…</p>}
      {state.phase === 'login' && <>
        <IssueNote issue={state.issue} />
        {onRequireSignIn && <button className="btn btn-primary" onClick={onRequireSignIn}>Ко входу</button>}
        <AdminHelp />
      </>}
      {state.phase === 'failed' && <>
        {state.outcome === 'sent' && <Notice kind="success">Почтовый сервис принял письмо. Статус пока не удалось обновить; доставка не гарантируется.</Notice>}
        {state.outcome === 'removed' && <Notice kind="success">Почта удалена. Статус пока не удалось обновить.</Notice>}
        <IssueNote issue={state.issue} />
        <button className="btn btn-secondary" disabled={retry !== 0} onClick={() => void flow.load()}>Обновить сведения</button>
      </>}
      {state.phase === 'status' && <EmailStatus flow={flow} />}
      {(state.phase === 'edit' || state.phase === 'remove') && <EmailEditor key={state.generation} flow={flow} />}
    </section>
  )
}

function EmailStatus({ flow }: { flow: RecoveryEmailFlow }) {
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
  const status = state.status!
  return <>
    {state.outcome === 'sent' && <Notice><strong>Письмо принято к отправке</strong><p>Почтовый сервис принял письмо для отправки. Доставка в ваш ящик ещё не подтверждена. Проверьте почту и папку «Спам».</p></Notice>}
    {state.outcome === 'removed' && <Notice kind="success">Адрес восстановления удалён. Пароль, второй фактор и сессии на устройствах сохранены.</Notice>}
    {status.verifiedEmail && <div className="recovery-email-box">
      <p className="recovery-kind">Подтверждённый адрес восстановления</p>
      <div className="recovery-email-line"><strong className="recovery-address">{status.verifiedEmail}</strong><span className="recovery-tag">✓ Подтверждён</span></div>
      <p className="recovery-caption">Можно использовать для восстановления пароля.</p>
      {status.verifiedAt && <p className="recovery-hint">Подтверждён {formatMoment(status.verifiedAt)}.</p>}
    </div>}
    {status.pendingEmail && <div className="recovery-email-box">
      <p className="recovery-kind">{status.verifiedEmail ? 'Новый адрес ожидает подтверждения' : 'Адрес ожидает подтверждения'}</p>
      <div className="recovery-email-line"><strong className="recovery-address">{status.pendingEmail}</strong><span className="recovery-tag pending">Не подтверждён</span></div>
      <p className="recovery-caption">{status.verifiedEmail ? 'Пока можно восстановить доступ только через прежний подтверждённый адрес.' : 'Пока этот адрес нельзя использовать для восстановления пароля.'}</p>
      {status.expiresAt && <p className="recovery-hint">Подтвердите до {formatMoment(status.expiresAt)}. Ссылка из письма действует 30 минут.</p>}
    </div>}
    {!status.verifiedEmail && !status.pendingEmail && <div className="recovery-email-box"><p className="recovery-empty-title">Адрес не добавлен</p><p className="recovery-caption">Добавьте и подтвердите личную почту, чтобы восстановить забытый пароль. Второй фактор всё равно понадобится.</p></div>}
    {!status.configured && <Notice kind="warning"><strong>Отправка почты сейчас недоступна</strong><p>Добавить или сменить адрес сейчас нельзя. Попробуйте позже; если нужен доступ к учётной записи, обратитесь к администратору.</p></Notice>}
    <div className="recovery-profile-actions">
      <button id="recovery-email-edit" className="btn btn-primary" disabled={!status.configured} onClick={() => void flow.load('edit')}>{status.verifiedEmail || status.pendingEmail ? 'Сменить адрес' : 'Добавить адрес'}</button>
      {status.pendingEmail && status.configured && <button id="recovery-email-resend" className="link-button" onClick={() => void flow.load('edit', undefined, true)}>Запросить письмо повторно</button>}
      {(status.verifiedEmail || status.pendingEmail) && <button id="recovery-email-remove" className="link-button recovery-danger" onClick={() => void flow.load('remove')}>Удалить адрес</button>}
    </div>
    <p className="recovery-security">Добавление, смена и удаление адреса подтверждаются вашим текущим кодом из приложения или резервным кодом.</p>
    {!status.configured && <AdminHelp />}
  </>
}

function EmailEditor({ flow }: { flow: RecoveryEmailFlow }) {
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
  const removing = state.phase === 'remove'
  const [email, setEmail] = useState(state.draftEmail ?? '')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [problem, setProblem] = useState('')
  const retry = useRetry(state.issue)
  function submit(event: FormEvent) {
    event.preventDefault()
    const parsed = removing ? null : RecoveryEmailAddress.safeParse(email)
    if (parsed && !parsed.success) { setProblem('Введите корректный адрес почты, не длиннее 254 символов.'); return }
    setProblem('')
    const factor = currentFactor(code, recovery)
    setCode('')
    void flow.mutate(removing ? 'remove' : 'request', { email: parsed?.success ? parsed.data : undefined, factor })
  }
  return (
    <form className="form" onSubmit={submit} noValidate>
      <h3 className={removing ? 'recovery-danger' : ''}>{removing ? 'Удалить адрес восстановления?' : state.status?.verifiedEmail ? 'Сменить адрес восстановления' : 'Добавить адрес восстановления'}</h3>
      {removing ? <>
        <Notice kind="warning">Подтверждённый адрес и все ожидающие подтверждения будут удалены. Прежние ссылки восстановления и подтверждения адреса перестанут работать.</Notice>
        <p className="recovery-delete-subtitle">Пароль, второй фактор и сессии на устройствах сохранятся. Для нового восстановления по почте потребуется снова добавить и подтвердить адрес.</p>
      </> : <>
        {state.status?.verifiedEmail && <Notice>До подтверждения нового адреса прежний останется доступен для восстановления пароля.</Notice>}
        <Field label="Личный email">
          <input id="recovery-email" className="input" type="email" autoComplete="email" autoCapitalize="none" maxLength={254} disabled={state.busy} value={email} onChange={e => setEmail(e.target.value)} />
        </Field>
        <p className="recovery-field-hint">Не меняет контактный email в карточке сотрудника.</p>
      </>}
      <FactorFields busy={state.busy} value={code} onChange={setCode} recovery={recovery} setRecovery={setRecovery} />
      {problem && <p className="recovery-field-error" role="alert">{problem}</p>}
      <IssueNote issue={state.issue} />
      <div className="recovery-form-actions">
        <button id="recovery-email-submit" className={`btn btn-primary${removing ? ' btn-danger' : ''}`} disabled={state.busy || retry !== 0}>{state.busy ? 'Подтверждаем…' : removing ? 'Удалить адрес' : 'Подтвердить и отправить письмо'}</button>
        <button type="button" className="btn btn-secondary" disabled={state.busy} onClick={() => void flow.load()}>Отмена</button>
      </div>
      {!removing && <p className="recovery-security">Адрес начнёт работать для восстановления только после перехода по письму и подтверждения в вашей действующей сессии. Ссылка действует 30 минут.</p>}
    </form>
  )
}
