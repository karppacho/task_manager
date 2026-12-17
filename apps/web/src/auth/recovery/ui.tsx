import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Field } from '../../components/ui'
import type { Factor } from './api'
import type { RecoveryIssue } from './flow'

export function useFlow<S>(flow: {
  open(): unknown; close(): void; subscribe(listener: () => void): () => void; getSnapshot(): S
}): S {
  useEffect(() => { void flow.open(); return () => flow.close() }, [flow])
  return useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot)
}

export function StateIcon({ kind = 'warn' }: { kind?: 'done' | 'warn' | 'login' | 'mail' }) {
  return <span className={`recovery-state-icon ${kind}`} aria-hidden="true">{kind === 'done' ? '✓' : kind === 'mail' || kind === 'login' ? '↗' : '!'}</span>
}

export function AdminHelp({ open = false }: { open?: boolean }) {
  return (
    <details className="recovery-help" open={open || undefined}>
      <summary>Как восстановить доступ через администратора</summary>
      <p>Обратитесь к администратору вашей компании.</p>
      <p><strong>Код из приложения или резервный код сохранился?</strong> Попросите ссылку для нового пароля: второй фактор останется прежним.</p>
      <p><strong>Нет ни кода из приложения, ни резервного кода?</strong> Потребуется «Сбросить вход» и новая ссылка-приглашение. Настройку пароля и второго фактора придётся пройти заново.</p>
    </details>
  )
}

export function useRetry(issue?: RecoveryIssue) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    setNow(Date.now())
    if (issue?.kind !== 'throttled' || !issue.retryAt) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [issue])
  return issue?.kind === 'throttled'
    ? issue.retryAt ? Math.max(0, Math.ceil((issue.retryAt - now) / 1000)) : null
    : 0
}

export function IssueNote({ issue }: { issue?: RecoveryIssue }) {
  const seconds = useRetry(issue)
  if (!issue) return null
  return (
    <div className={`recovery-notice ${issue.kind === 'throttled' ? 'warning' : 'error'}`} role="alert" data-issue={issue.kind}>
      {issue.message}
      {typeof seconds === 'number' && seconds > 0 && <p>Повторить можно через {seconds} с.</p>}
    </div>
  )
}

export function Notice({ kind = '', children }: { kind?: 'warning' | 'success' | ''; children: ReactNode }) {
  return <div className={`recovery-notice ${kind}`}>{children}</div>
}

export function FactorFields({ busy, onChange, value, recovery, setRecovery }: {
  busy: boolean; value: string; onChange(value: string): void; recovery: boolean; setRecovery(value: boolean): void
}) {
  return (
    <div className="recovery-factor">
      <Field label={recovery ? 'Резервный код' : 'Код из приложения'}>
        <input
          id="recovery-factor"
          className={`input ${recovery ? 'mono-input recovery-backup' : 'code-input'}`}
          type="text"
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          maxLength={recovery ? 64 : 6}
          value={value}
          disabled={busy}
          onChange={event => onChange(recovery ? event.target.value : event.target.value.replace(/\D/g, ''))}
        />
      </Field>
      <p className="recovery-field-hint">{recovery ? 'Один из сохранённых резервных кодов. Каждый код работает один раз.' : 'Шесть цифр из вашего приложения-аутентификатора.'}</p>
      <button type="button" className="link-button" disabled={busy} onClick={() => { setRecovery(!recovery); onChange('') }}>
        {recovery ? 'Ввести код из приложения' : 'Использовать резервный код'}
      </button>
    </div>
  )
}

export function currentFactor(value: string, recovery: boolean): Factor {
  return recovery ? { recoveryCode: value.trim() } : { code: value.trim() }
}
