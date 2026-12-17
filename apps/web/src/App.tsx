import { useEffect, useState } from 'react'
import type { UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { DEMO, serverApi } from './api'
import { isUnauthorized, startupMessage } from './api/errors'
import { request, setUnauthorizedHandler } from './api/http'
import { isCurrentSession, sessionEnded, sessionEpoch, sessionRevision, synchronizeSession } from './pwa/session'
import { clearWorkspaceFreshness } from './pwa/freshness'
import { clearConnectivityDiagnostics, startConnectivityDiagnostics } from './pwa/connectivityDiagnostics'
import { InvitePage } from './auth/InvitePage'
import { OAuthConsent } from './auth/OAuthConsent'
import { LoginPage } from './auth/LoginPage'
import { PasswordPage } from './auth/PasswordPage'
import { ConfirmRecoveryEmail, RecoverPasswordForm } from './auth/recovery'
import { MainScreen } from './components/MainScreen'
import { UpdatePrompt } from './pwa/UpdatePrompt'
import { CheckPageButton } from './components/ui'
import { inviteTokenFromPath, oauthRequestFromPath, passwordTokenFromPath, recoveryLinkFromAddress, replaceWithHome, replaceWithOwnProfile } from './routes'

export function App() {
  // The GitHub Pages demo has no server: mock data, no login.
  return <>{DEMO ? <MainScreen onSignedOut={() => {}} /> : <LiveApp />}<UpdatePrompt /></>
}

const STARTUP_RETRY_MS = 15_000

type Session =
  | { kind: 'loading' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'anon'; expired?: boolean; notice?: 'password-changed' }
  | { kind: 'user'; me: UserDto }

function LiveApp() {
  const [inviteToken, setInviteToken] = useState(inviteTokenFromPath)
  const [passwordToken, setPasswordToken] = useState(passwordTokenFromPath)
  const [recoveryLink, setRecoveryLink] = useState(() => recoveryLinkFromAddress())
  const [confirmLogin, setConfirmLogin] = useState(false)
  // Signing in (if needed) happens first; the consent screen then replaces the app.
  const [oauthRequest] = useState(oauthRequestFromPath)
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [startupWorkspace, setStartupWorkspace] = useState<Promise<WorkspaceDto> | undefined>()

  const diagnosticsActor = session.kind === 'user' ? session.me.id : undefined
  useEffect(() => {
    if (!diagnosticsActor) {
      if (session.kind === 'anon') clearConnectivityDiagnostics()
      return
    }
    const epoch = sessionEpoch()
    const stop = startConnectivityDiagnostics(async payload => {
      await request('POST', '/diagnostics', payload, { background: true })
    }, {
      canSend: () => sessionEpoch() === epoch && isCurrentSession(sessionRevision()),
      revision: sessionEpoch,
    })
    return () => { stop(); clearConnectivityDiagnostics() }
  }, [diagnosticsActor, session.kind])

  // Any 401 outside the auth flow means the session ended: back to the login screen.
  useEffect(() => {
    setUnauthorizedHandler((expired) => {
      clearConnectivityDiagnostics()
      clearWorkspaceFreshness()
      setStartupWorkspace(undefined)
      // The first /me and /workspace probes also receive a 401 for a new visitor.
      // Revocation and cache clearing are unconditional. Only a signed-in screen can expire.
      setSession(current => current.kind === 'anon' ? current : { kind: 'anon', expired: expired && current.kind === 'user' })
    })
    return () => setUnauthorizedHandler(null)
  }, [])

  useEffect(() => {
    // The invitation and the new password are met without a session: no «who am I» behind them.
    const publicLink = recoveryLinkFromAddress()
    if (inviteTokenFromPath() || passwordTokenFromPath() || publicLink?.kind === 'recover-password') return
    let ignore = false
    void (async () => {
      await synchronizeSession()
      if (ignore) return
      if (sessionEnded()) { setSession({ kind: 'anon' }); return }
      const revision = sessionRevision()
      // Both snapshots share one network/cache deadline after the persisted epoch has been read.
      if (publicLink?.kind !== 'confirm-email') {
        const workspaceLoad = serverApi.loadWorkspace()
        void workspaceLoad.catch(() => undefined)
        setStartupWorkspace(workspaceLoad)
      }
      try {
        const { me } = await serverApi.me()
        if (!ignore && isCurrentSession(revision)) setSession({ kind: 'user', me })
      } catch (error: unknown) {
        if (!ignore && revision === sessionRevision()) setSession(isUnauthorized(error) ? { kind: 'anon' } : { kind: 'failed', error })
      }
    })().catch((error: unknown) => { if (!ignore) setSession({ kind: 'failed', error }) })
    return () => {
      ignore = true
    }
  }, [attempt])

  // The server may be restarting or the phone offline: try again by itself, not only on «Повторить».
  const failed = session.kind === 'failed'
  useEffect(() => {
    if (!failed) return
    const retry = () => setAttempt((n) => n + 1)
    const onVisible = () => document.visibilityState === 'visible' && retry()
    const timer = setInterval(retry, STARTUP_RETRY_MS)
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [failed])

  const signedIn = (me: UserDto) => { setConfirmLogin(false); setSession({ kind: 'user', me }) }
  const closeRecovery = (profile = false) => {
    if (profile && session.kind === 'user') replaceWithOwnProfile()
    else replaceWithHome()
    setRecoveryLink(null)
    setConfirmLogin(false)
    setStartupWorkspace(undefined)
    if (session.kind !== 'user') { setSession({ kind: 'loading' }); setAttempt(value => value + 1) }
  }

  if (inviteToken) {
    return (
      <InvitePage
        token={inviteToken}
        onDone={(me) => {
          replaceWithHome()
          setInviteToken(null)
          setSession({ kind: 'user', me })
        }}
      />
    )
  }

  if (passwordToken) {
    return (
      <PasswordPage
        token={passwordToken}
        onDone={(me) => {
          replaceWithHome()
          setPasswordToken(null)
          setSession({ kind: 'user', me })
        }}
      />
    )
  }

  // Recovery is public even when no current session can be established.
  if (recoveryLink?.kind === 'recover-password') return <RecoverPasswordForm token={recoveryLink.token} onBack={() => closeRecovery()} onDone={me => {
    replaceWithHome()
    setRecoveryLink(null)
    setStartupWorkspace(undefined)
    signedIn(me)
  }} />

  // Login keeps the confirmation proof in the fragment and returns to this exact form after successful verification.
  if (recoveryLink?.kind === 'confirm-email' && session.kind !== 'loading' && session.kind !== 'failed') {
    if (confirmLogin) return <LoginPage notice="Войдите в учётную запись, для которой вы подтверждаете почту." onSignedIn={signedIn} />
    return <ConfirmRecoveryEmail token={recoveryLink.token} userId={session.kind === 'user' ? session.me.id : undefined}
      onRequireSignIn={() => { setConfirmLogin(true); setStartupWorkspace(undefined); setSession({ kind: 'anon' }) }}
      onDone={() => closeRecovery(true)} onBack={() => closeRecovery()} />
  }

  switch (session.kind) {
    case 'loading':
      return <p className="app-message">Загрузка…</p>
    case 'failed':
      return (
        <div className="app-message">
          <p>{startupMessage(session.error)}</p>
          <CheckPageButton error={session.error} className="btn btn-primary" />
          <button type="button" className="btn btn-secondary" onClick={() => setAttempt(attempt + 1)}>
            Повторить
          </button>
        </div>
      )
    case 'anon':
      return (
        <LoginPage
          notice={session.notice === 'password-changed' ? 'Пароль изменён. Войдите снова с новым паролем.' : session.expired ? 'Сессия закончилась — войдите снова.' : null}
          onSignedIn={signedIn}
        />
      )
    case 'user':
      if (oauthRequest) return <OAuthConsent requestId={oauthRequest} me={session.me} />
      return <MainScreen key={session.me.id} initialLoad={startupWorkspace} onSignedOut={(reason?: 'password-changed' | 'session-ended') => {
        clearConnectivityDiagnostics()
        setStartupWorkspace(undefined)
        setSession({ kind: 'anon', expired: reason === 'session-ended', ...(reason === 'password-changed' ? { notice: reason } : {}) })
      }} />
  }
}
