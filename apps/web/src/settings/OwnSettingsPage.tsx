import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MeResponse } from '@task-manager/shared/model'
import { request } from '../api/http'
import { ErrorNote, useAction } from '../components/ui'
import { useFeatures } from '../features'
import { NotificationPrefs } from '../notifications'
import { AiConnections } from '../people/AiConnections'
import { InstallCard } from '../pwa/InstallCard'
import { PushSettings } from '../pwa/PushSettings'
import { isCurrentSession, onSessionEnded, sessionRevision } from '../pwa/session'
import { RecoveryEmailSettings } from '../auth/recovery'
import { OwnPasswordForm } from '../auth/own-password/OwnPasswordForm'
import { TelegramLink } from '../telegram/TelegramLink'
import { OWN_SETTINGS_TABS, type OwnSettingsPageProps, type OwnSettingsTab } from './types'
import './ownSettings.css'

const GROUPS: Record<OwnSettingsTab, string> = {
  profile: 'Профиль',
  notifications: 'Уведомления',
  connections: 'AI и подключения',
  security: 'Безопасность',
}
const CONNECTIONS_ANCHOR = { anchor: 'nav.settings-connections' }
const NOTIFICATIONS_ANCHOR = { anchor: 'nav.settings-notifications' }

interface Access {
  scope: string
  revision: unknown
  authority: string
  phase: 'ready' | 'failed' | 'login'
  error?: unknown
}

/** Independent child: only A changes the address, and only B supplies the personal profile host. */
export function OwnSettingsPage(props: OwnSettingsPageProps) {
  // Content invalidation is independent of own identity. A real session transition still hides children
  // during render, before effects; our own temporary auth pause must not unmount an in-flight form.
  const authority = useSyncExternalStore(onSessionEnded, () => sessionRevision().split('|')[0]!)
  const [access, setAccess] = useState<Access | null>(null)
  const [retry, setRetry] = useState(0)
  const { viewer, revision } = props
  const scope = `${viewer.id}:${viewer.role}:${viewer.isAdmin}:${viewer.disabled}`
  useEffect(() => {
    let active = true
    setAccess(null)
    const stamp = sessionRevision()
    void request<MeResponse>('GET', '/auth/me').then(({ me }) => {
      if (!active) return
      const allowed = isCurrentSession(stamp) && me.id === viewer.id && !me.disabled && !viewer.disabled
        && me.role === viewer.role && me.isAdmin === viewer.isAdmin
      setAccess({ scope, revision, authority, phase: allowed ? 'ready' : 'login' })
    }, error => {
      if (!active) return
      setAccess({ scope, revision, authority, phase: isCurrentSession(stamp) ? 'failed' : 'login', error })
    })
    return () => { active = false }
  }, [scope, revision, authority, retry])
  // Check props during render as well: effects run after paint and must not expose the preceding user's child.
  const current = access?.scope === scope && Object.is(access.revision, revision) && access.authority === authority
  const phase = current ? access.phase : 'loading'
  const selected = OWN_SETTINGS_TABS.includes(props.tab) ? props.tab : 'profile'
  const page = useRef<HTMLElement>(null)
  const previousTab = useRef(selected)
  useLayoutEffect(() => {
    if (previousTab.current === selected) return
    previousTab.current = selected
    if (page.current && page.current.getClientRects().length > 0) window.scrollTo({ top: 0 })
  }, [selected])
  return (
    <section ref={page} className="own-settings" aria-labelledby="own-settings-title">
      <header className="own-settings-top">
        <h1 id="own-settings-title" className="own-settings-heading"><span className="marker">Настройки</span></h1>
        <nav className="own-settings-nav" aria-label="Группы настроек">
          {OWN_SETTINGS_TABS.map(tab => (
            <button type="button" key={tab} aria-current={selected === tab ? 'page' : undefined}
              className={selected === tab ? 'is-active' : undefined} data-help={tab === 'connections' ? CONNECTIONS_ANCHOR.anchor : tab === 'notifications' ? NOTIFICATIONS_ANCHOR.anchor : undefined}
              onClick={() => props.onTabChange(tab)}>
              {GROUPS[tab]}
            </button>
          ))}
        </nav>
      </header>
      <div className="own-settings-content" data-settings-group={phase === 'ready' ? selected : undefined} role="region" aria-label={GROUPS[selected]}>
        {phase === 'loading' && <section className="card own-settings-panel"><p role="status">Проверяем собственную учётную запись…</p></section>}
        {phase === 'login' && <section className="card own-settings-panel"><h2>Нужен действующий вход</h2><p>Личные настройки скрыты. Войдите снова.</p><button type="button" className="btn btn-primary" onClick={() => props.onRequireSignIn('session-ended')}>Перейти ко входу</button></section>}
        {phase === 'failed' && <section className="card own-settings-panel"><h2>Не удалось открыть настройки</h2><p>Личные сведения скрыты. Проверьте соединение и повторите попытку.</p><ErrorNote error={access?.error} /><button type="button" className="btn btn-secondary" onClick={() => setRetry(value => value + 1)}>Повторить</button></section>}
        {phase === 'ready' && <SettingsBody key={`${viewer.id}:${authority}:${retry}`} {...props} tab={selected} />}
      </div>
    </section>
  )
}

function SettingsBody(props: OwnSettingsPageProps) {
  const features = useFeatures()
  switch (props.tab) {
    case 'profile': return props.renderOwnProfile({ viewer: props.viewer, lookup: props.lookup, onChanged: props.onChanged })
    case 'notifications': return <>
      <InstallCard />
      <PushSettings />
      <section className="card own-settings-panel own-settings-telegram">
        {features.telegram ? <TelegramLink botUsername={features.telegram.botUsername} /> : <>
          <div className="own-settings-telegram-title"><h2>Telegram</h2><span className="own-settings-telegram-status">Подключение недоступно</span></div>
          <p className="muted">Уведомления о задачах и напоминания в Telegram.</p>
          <p className="form-notice">Telegram пока не настроен. Обратитесь к администратору, чтобы включить подключение.</p>
          <div><button type="button" className="btn btn-secondary btn-sm" disabled>Подключить Telegram</button></div>
        </>}
      </section>
      <NotificationPrefs isOwner={props.viewer.role === 'owner'} />
    </>
    case 'connections': return <section className="card own-settings-panel"><h2>AI и подключения</h2><p>Личные подключения помощников к Task manager.</p><AiConnections /></section>
    case 'security': return <>
      <OwnPasswordForm userId={props.viewer.id} revision={props.revision} onRequireSignIn={props.onRequireSignIn} />
      <RecoveryEmailSettings userId={props.viewer.id} revision={props.revision} onRequireSignIn={() => props.onRequireSignIn('session-ended')} />
      <SessionActions onSignOut={props.onSignOut} />
    </>
  }
}

function SessionActions({ onSignOut }: Pick<OwnSettingsPageProps, 'onSignOut'>) {
  const action = useAction()
  return <section className="card own-settings-panel">
    <h2>Сеансы</h2>
    <p>Завершить вход на этом устройстве или на всех устройствах, включая долгий вход.</p>
    <div className="own-settings-actions">
      <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => void action.run(() => onSignOut(false))}>Выйти на этом устройстве</button>
      <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => void action.run(() => onSignOut(true))}>Выйти на всех устройствах</button>
    </div>
    <ErrorNote error={action.error} />
  </section>
}
