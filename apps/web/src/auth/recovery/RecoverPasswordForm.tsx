import { useMemo, useState, useSyncExternalStore, type FormEvent } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { Field, formatMoment } from '../../components/ui'
import { AuthShell } from '../AuthShell'
import { recoveryApi, type RecoveryClient } from './api'
import { PasswordRecoveryFlow, recoveryPasswordProblem } from './flow'
import { PasswordRecoveryRequest } from './PasswordRecoveryRequest'
import { AdminHelp, currentFactor, FactorFields, IssueNote, StateIcon, useFlow, useRetry } from './ui'
import './recovery.css'

export interface RecoverPasswordFormProps {
  token: string; onDone(me: UserDto): void; onBack(): void; client?: RecoveryClient
}
export function RecoverPasswordForm({ token, onDone, onBack, client = recoveryApi }: RecoverPasswordFormProps) {
  const flow = useMemo(() => new PasswordRecoveryFlow(client, token), [client, token])
  const state = useFlow(flow)
  const [requestToken, setRequestToken] = useState<string | null>(null)
  if (requestToken === token) return <PasswordRecoveryRequest client={client} onBack={onBack} />
  if (state.phase === 'done') {
    return (
      <AuthShell className="recovery-auth" title="Пароль изменён" stateIcon={<StateIcon kind="done" />}>
        <div className="form" data-recovery="password" data-state="success">
          <p>Новый пароль сохранён. Вы вошли на этом устройстве.</p>
          <ul className="recovery-facts">
            <li>Предыдущие сессии, включая долгий вход, отозваны. На остальных устройствах нужно войти заново.</li>
            <li>Код из приложения и остальные резервные коды сохраняются. Использованный резервный код больше не сработает.</li>
          </ul>
          <button id="recovery-done" className="btn btn-primary btn-block" onClick={() => { const me = flow.completedMe(); if (me) onDone(me) }}>Продолжить работу</button>
        </div>
      </AuthShell>
    )
  }
  if (state.phase === 'invalid' || state.phase === 'failed') {
    return (
      <AuthShell className="recovery-auth" title={state.phase === 'invalid' ? 'Ссылка недействительна' : 'Не удалось открыть ссылку'} stateIcon={state.phase === 'invalid' ? <StateIcon /> : undefined}>
        <div className="form" data-recovery="password" data-state={state.phase === 'invalid' ? 'invalid' : state.issue?.kind}>
          {state.phase === 'invalid' ? <>
            <p>Ссылка могла истечь, быть использована или отозвана. Также могло быть исчерпано допустимое число ошибочных подтверждений.</p>
            <p className="muted">Пароль по этой ссылке изменить нельзя. Запросите новую ссылку или обратитесь к администратору.</p>
          </> : state.issue?.kind === 'unavailable'
            ? <div className="recovery-notice error" role="alert"><strong>Сервис временно недоступен</strong>Попробуйте позже. Если восстановить доступ по почте не получится, обратитесь к администратору.</div>
            : <IssueNote issue={state.issue} />}
          {state.phase === 'invalid'
            ? <button className="btn btn-primary btn-block" onClick={() => setRequestToken(token)}>Запросить новую ссылку</button>
            : <RetryLoad flow={flow} />}
          <button className="link-button" onClick={onBack}>{state.phase === 'invalid' ? 'Ко входу' : 'Вернуться ко входу'}</button>
          <AdminHelp open={state.phase === 'failed' && state.issue?.kind === 'unavailable'} />
        </div>
      </AuthShell>
    )
  }
  return (
    <AuthShell className="recovery-auth" title="Новый пароль" lead="Подтвердите смену своим текущим вторым фактором.">
      {state.phase === 'loading'
        ? <p className="muted" role="status" data-recovery="password" data-state="loading">Проверяем ссылку…</p>
        : <PasswordFields key={state.generation} flow={flow} onBack={onBack} />}
    </AuthShell>
  )
}

function RetryLoad({ flow }: { flow: PasswordRecoveryFlow }) {
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
  const retry = useRetry(state.issue)
  return <button className="btn btn-primary btn-block" disabled={retry !== 0} onClick={() => void flow.load()}>Попробовать ещё раз</button>
}

function PasswordFields({ flow, onBack }: { flow: PasswordRecoveryFlow; onBack(): void }) {
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [problem, setProblem] = useState('')
  const retry = useRetry(state.issue)
  function submit(event: FormEvent) {
    event.preventDefault()
    const issue = recoveryPasswordProblem(password, repeat, state.info?.login ?? '')
    if (issue) { setProblem(issue); return }
    setProblem('')
    const factor = currentFactor(code, recovery)
    setCode('')
    void flow.confirm(password, repeat, factor)
  }
  return (
    <form className="form" onSubmit={submit} noValidate data-recovery="password" data-state={state.issue?.kind ?? 'form'}>
      <div className="recovery-identity">Учётная запись: <strong>{state.info?.login}</strong><br />Ссылка действует до {formatMoment(state.info?.expiresAt ?? '')}.</div>
      <Field label="Новый пароль">
        <input id="recovery-password" className="input" type="password" autoComplete="new-password" maxLength={256} value={password} disabled={state.busy} onChange={e => setPassword(e.target.value)} />
      </Field>
      <Field label="Повторите пароль">
        <input id="recovery-repeat" className="input" type="password" autoComplete="new-password" maxLength={256} value={repeat} disabled={state.busy} onChange={e => setRepeat(e.target.value)} />
      </Field>
      <div className="recovery-rules">Пароль:<ul><li>от 10 до 256 символов;</li><li>не совпадает с логином.</li></ul></div>
      <FactorFields busy={state.busy} value={code} onChange={setCode} recovery={recovery} setRecovery={setRecovery} />
      {problem && <p className="recovery-field-error" role="alert">{problem}</p>}
      <IssueNote issue={state.issue} />
      <button id="recovery-confirm" className="btn btn-primary btn-block" disabled={state.busy || retry !== 0}>{state.busy ? 'Подтверждаем…' : 'Сменить пароль и войти'}</button>
      <p className="recovery-security">Нет кода из приложения и резервного кода? Обратитесь к администратору: потребуется сброс входа. Email не заменяет второй фактор.</p>
      <button type="button" className="link-button" onClick={onBack}>Вернуться ко входу</button>
    </form>
  )
}
