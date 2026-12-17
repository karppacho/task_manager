import { useMemo } from 'react'
import { fullName } from '../../workspace'
import { AuthShell } from '../AuthShell'
import { recoveryApi, type RecoveryClient } from './api'
import { RecoveryEmailFlow } from './flow'
import { AdminHelp, IssueNote, StateIcon, useFlow, useRetry } from './ui'
import './recovery.css'

export interface ConfirmRecoveryEmailProps {
  token: string; userId?: string; onRequireSignIn(): void; onDone?(): void; onBack(): void; client?: RecoveryClient
}
export function ConfirmRecoveryEmail({ token, userId, onRequireSignIn, onDone, onBack, client = recoveryApi }: ConfirmRecoveryEmailProps) {
  const flow = useMemo(() => new RecoveryEmailFlow(client, userId, token), [client, userId, token])
  const state = useFlow(flow)
  const retry = useRetry(state.issue)
  if (state.phase === 'login') {
    return (
      <AuthShell className="recovery-auth" title={state.issue ? 'Подтверждение недоступно' : 'Подтверждение почты'} stateIcon={state.issue ? undefined : <StateIcon kind="login" />}>
        <div className="form" data-recovery="confirm-email" data-state="login">
          {!state.issue && <><p>Для подтверждения адреса нужна действующая сессия вашей учётной записи.</p><p className="muted">Войдите и вернитесь к подтверждению. Адрес из письма до входа здесь не показывается.</p></>}
          <IssueNote issue={state.issue} />
          <button id="recovery-sign-in" className="btn btn-primary btn-block" onClick={onRequireSignIn}>{state.issue ? 'Обновить вход' : 'Войти для подтверждения'}</button>
          {!state.issue && <button className="link-button" onClick={onBack}>К обычному входу</button>}
          {state.issue && <AdminHelp />}
        </div>
      </AuthShell>
    )
  }
  if (state.phase === 'done') {
    return (
      <AuthShell className="recovery-auth" title="Почта подтверждена" stateIcon={<StateIcon kind="done" />}>
        <div className="form" data-recovery="confirm-email" data-state="success">
          <p>Личный адрес подтверждён. Теперь его можно использовать для восстановления пароля.</p>
          <div className="recovery-email-box"><strong className="recovery-address">{state.status?.verifiedEmail}</strong><span className="recovery-tag">✓ Подтверждён</span></div>
          <p className="muted">Контактный email, пароль и код из приложения не меняются.</p>
          <button id="recovery-email-done" className="btn btn-primary btn-block" onClick={onDone ?? onBack}>В собственный профиль</button>
        </div>
      </AuthShell>
    )
  }
  if (state.phase === 'invalid' || state.phase === 'failed') {
    return (
      <AuthShell className="recovery-auth" title={state.phase === 'invalid' ? 'Ссылка недействительна' : 'Не удалось подтвердить почту'} stateIcon={state.phase === 'invalid' ? <StateIcon /> : undefined}>
        <div className="form" data-recovery="confirm-email" data-state={state.phase === 'invalid' ? 'invalid' : state.issue?.kind}>
          {state.outcome === 'confirmed' && <p className="muted">Подтверждение выполнено, но актуальный статус пока не удалось загрузить.</p>}
          {state.phase === 'invalid' ? <>
            <p>Ссылка могла истечь, быть использована или отозвана. Также могло быть исчерпано допустимое число ошибочных подтверждений.</p>
            <p className="muted">Откройте собственный профиль и запросите новое подтверждение адреса.</p>
          </> : state.issue?.kind === 'unavailable'
            ? <div className="recovery-notice error" role="alert">Сервис временно недоступен. Подтверждение не получено. Повторите позже или проверьте состояние в собственном профиле.</div>
            : state.issue?.kind === 'conflict'
              ? <div className="recovery-notice error" role="alert">Этот адрес уже используется для восстановления доступа. Выберите другой адрес в собственном профиле.</div>
              : <IssueNote issue={state.issue} />}
          <button className="btn btn-primary btn-block" onClick={onDone ?? onBack}>В собственный профиль</button>
          {state.phase === 'failed' && state.issue?.kind !== 'conflict' && <button className="link-button" disabled={retry !== 0} onClick={() => void flow.load(state.outcome === 'confirmed' ? 'done' : undefined, state.outcome)}>Попробовать ещё раз</button>}
          {state.phase === 'invalid' && <button className="link-button" onClick={onBack}>Ко входу</button>}
        </div>
      </AuthShell>
    )
  }
  return (
    <AuthShell className="recovery-auth" title="Подтвердить почту?">
      <div className="form" data-recovery="confirm-email" data-state={state.phase === 'loading' ? 'loading' : 'ready'}>
        {state.phase === 'loading' ? <p className="muted" role="status">Проверяем доступ…</p> : <>
          <div className="recovery-identity">Вы вошли как <strong>{state.me ? fullName(state.me) : ''}</strong><br />{state.me?.login}</div>
          <p>Подтвердите адрес восстановления, указанный в собственном профиле:</p>
          <div className="recovery-email-box">
            <span className="recovery-address">{state.status?.pendingEmail}</span>
            <span className="recovery-tag pending">Ожидает подтверждения</span>
          </div>
          <p className="muted">Он заменит прежний адрес восстановления. Контактный email не изменится.</p>
          <IssueNote issue={state.issue} />
          <button id="recovery-email-confirm" className="btn btn-primary btn-block" disabled={state.busy || retry !== 0} onClick={() => void flow.mutate('confirm')}>{state.busy ? 'Подтверждаем…' : 'Подтвердить адрес'}</button>
          <button className="link-button" onClick={onDone ?? onBack}>Отмена · в собственный профиль</button>
        </>}
      </div>
    </AuthShell>
  )
}
