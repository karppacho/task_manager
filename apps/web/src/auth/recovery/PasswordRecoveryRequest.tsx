import { useMemo, useState, useSyncExternalStore, type FormEvent } from 'react'
import { RecoveryEmailAddress } from '@task-manager/shared/model'
import { Field } from '../../components/ui'
import { AuthShell } from '../AuthShell'
import { recoveryApi, type RecoveryClient } from './api'
import { PasswordRequestFlow } from './flow'
import { AdminHelp, IssueNote, StateIcon, useFlow, useRetry } from './ui'
import './recovery.css'

export interface PasswordRecoveryRequestProps { onBack(): void; client?: RecoveryClient }
export function PasswordRecoveryRequest({ onBack, client = recoveryApi }: PasswordRecoveryRequestProps) {
  const flow = useMemo(() => new PasswordRequestFlow(client), [client])
  const state = useFlow(flow)
  if (state.phase === 'accepted') {
    return (
      <AuthShell className="recovery-auth" title="Запрос принят" stateIcon={<StateIcon kind="mail" />}>
        <div className="form" data-recovery="request" data-state="accepted">
          <p>Запрос принят к обработке. Проверьте почту и папку «Спам».</p>
          <p className="muted">Если письмо не пришло, попробуйте позже или обратитесь к администратору.</p>
          <button className="btn btn-secondary btn-block" onClick={() => flow.again()}>Указать другой адрес</button>
          <button className="link-button" onClick={onBack}>Вернуться ко входу</button>
          <AdminHelp />
        </div>
      </AuthShell>
    )
  }
  return (
    <AuthShell className="recovery-auth" title="Забыли пароль?" lead="Восстановление по email сохраняет текущий второй фактор входа.">
      <RequestFields key={state.generation} flow={flow} onBack={onBack} />
    </AuthShell>
  )
}

function RequestFields({ flow, onBack }: { flow: PasswordRequestFlow; onBack(): void }) {
  const state = useFlowSnapshot(flow)
  const [email, setEmail] = useState('')
  const [problem, setProblem] = useState('')
  const retry = useRetry(state.issue)
  function submit(event: FormEvent) {
    event.preventDefault()
    const parsed = RecoveryEmailAddress.safeParse(email)
    if (!parsed.success) { setProblem('Введите корректный адрес почты, не длиннее 254 символов.'); return }
    setProblem('')
    void flow.submit(parsed.data)
  }
  return (
    <form className="form" onSubmit={submit} noValidate data-recovery="request" data-state={state.issue?.kind ?? 'form'}>
      <Field label="Подтверждённый адрес восстановления">
        <input id="recovery-email" className="input" type="email" autoComplete="email" autoCapitalize="none" maxLength={254} value={email} disabled={state.busy} onChange={e => setEmail(e.target.value)} />
      </Field>
      <p className="recovery-field-hint">Личная почта, которую вы заранее подтвердили в своём профиле. Контактный email сотрудника может отличаться.</p>
      {problem && <p className="recovery-field-error" role="alert">{problem}</p>}
      {state.issue?.kind === 'unavailable'
        ? <div className="recovery-notice error" role="alert"><strong>Восстановление по почте сейчас недоступно</strong>Попробуйте позже или обратитесь к администратору.</div>
        : <IssueNote issue={state.issue} />}
      <button id="recovery-request" className="btn btn-primary btn-block" disabled={state.busy || retry !== 0}>{state.busy ? 'Обрабатываем…' : state.issue?.kind === 'unavailable' ? 'Попробовать ещё раз' : 'Продолжить'}</button>
      <button type="button" className="link-button" onClick={onBack}>Вернуться ко входу</button>
      <AdminHelp open={state.issue?.kind === 'unavailable'} />
    </form>
  )
}

// The parent owns the lifecycle; children only subscribe to its current generation.
function useFlowSnapshot(flow: PasswordRequestFlow) {
  return useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
}
