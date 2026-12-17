import { useEffect, useState } from 'react'
import type { OAuthRequestDto, UserDto } from '@task-manager/shared/model'
import { errorMessage } from '../api/errors'
import { aiApi } from '../api/server'
import { CheckPageButton, ErrorNote, useAction } from '../components/ui'
import { fullName } from '../workspace'
import { AuthShell } from './AuthShell'
import './oauth.css'

type Load = { kind: 'loading' } | { kind: 'ready'; request: OAuthRequestDto } | { kind: 'failed'; message: string; error: unknown }

/**
 * /oauth/consent?request=<id>: an AI assistant asks for access to the signed-in person's tasks (MCP, tasks).
 * Signing in first goes through the usual login with 2FA; this screen only asks «Разрешить / Отказать».
 */
export function OAuthConsent({ requestId, me }: { requestId: string; me: UserDto }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [redirecting, setRedirecting] = useState(false)
  const action = useAction()

  useEffect(() => {
    let alive = true
    aiApi
      .oauthRequest(requestId)
      .then((request) => alive && setLoad({ kind: 'ready', request }))
      .catch((error: unknown) => alive && setLoad({ kind: 'failed', message: errorMessage(error), error }))
    return () => {
      alive = false
    }
  }, [requestId])

  function decide(approve: boolean) {
    void action.run(async () => {
      const { redirectUrl } = await aiApi.decide(requestId, { approve })
      setRedirecting(true)
      window.location.assign(redirectUrl)
    })
  }

  if (load.kind === 'loading') {
    return (
      <AuthShell title="Подключение нейросети">
        <p className="muted">Загрузка…</p>
      </AuthShell>
    )
  }

  if (load.kind === 'failed') {
    return (
      <AuthShell title="Подключение не получилось" lead={load.message}>
        <p className="muted">Вернитесь в нейросеть и подключите Task manager ещё раз.</p>
        <CheckPageButton error={load.error} className="btn btn-primary oauth-home" />
        <a className="btn btn-secondary oauth-home" href="/">
          Открыть задачи
        </a>
      </AuthShell>
    )
  }

  const { clientName, redirectHost } = load.request
  return (
    <AuthShell
      title={`${clientName} просит доступ`}
      lead={
        <>
          <strong>{clientName}</strong> просит доступ к вашим задачам от вашего имени: смотреть, ставить и менять задачи, писать в чаты
          задач — ровно то, что вы можете сами.
        </>
      }
    >
      <p className="oauth-who">
        Вы вошли как <strong>{fullName(me)}</strong>. После ответа вы вернётесь на <span className="mono-label">{redirectHost}</span>.
      </p>
      <p className="muted oauth-hint">Отключить доступ можно в любой момент: ваша карточка → «Подключённые нейросети».</p>
      <ErrorNote error={action.error} />
      <div className="auth-actions oauth-actions">
        <button type="button" className="btn btn-primary" disabled={action.busy || redirecting} onClick={() => decide(true)}>
          Разрешить
        </button>
        <button type="button" className="btn btn-secondary" disabled={action.busy || redirecting} onClick={() => decide(false)}>
          Отказать
        </button>
      </div>
    </AuthShell>
  )
}
