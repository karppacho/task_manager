import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { App } from './App'

const host = vi.hoisted(() => ({
  states: [] as unknown[], position: 0, effectPosition: 0,
  effects: [] as { deps?: readonly unknown[]; cleanup?: () => void }[],
  pending: [] as (() => void)[],
  unauthorized: null as null | ((expired: boolean) => void),
  me: vi.fn(), loadWorkspace: vi.fn(), synchronize: vi.fn(),
}))
// Execute only the host's hooks; public/auth children remain elements with their actual host callbacks.
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = host.position++
    if (!(index in host.states)) host.states[index] = typeof initial === 'function' ? initial() : initial
    return [host.states[index], (next: unknown) => { host.states[index] = typeof next === 'function' ? next(host.states[index]) : next }]
  },
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = host.effectPosition++, previous = host.effects[index]
    if (previous && deps && previous.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps![i]))) return
    host.effects[index] = { deps, cleanup: previous?.cleanup }
    host.pending.push(() => {
      host.effects[index]!.cleanup?.()
      host.effects[index]!.cleanup = effect() || undefined
    })
  },
}))
vi.mock('./api', () => ({ DEMO: false, serverApi: { me: host.me, loadWorkspace: host.loadWorkspace } }))
vi.mock('./api/http', () => ({ setUnauthorizedHandler: (fn: typeof host.unauthorized) => { host.unauthorized = fn } }))
vi.mock('./api/errors', () => ({ isUnauthorized: (error: unknown) => error === 'unauthorized', startupMessage: () => 'failure' }))
vi.mock('./pwa/session', () => ({ isCurrentSession: () => true, sessionEnded: () => false, sessionRevision: () => 'A', synchronizeSession: host.synchronize }))
vi.mock('./pwa/freshness', () => ({ clearWorkspaceFreshness: vi.fn() }))
vi.mock('./auth/InvitePage', () => ({ InvitePage: 'InvitePage' }))
vi.mock('./auth/PasswordPage', () => ({ PasswordPage: 'PasswordPage' }))
vi.mock('./auth/LoginPage', () => ({ LoginPage: 'LoginPage' }))
vi.mock('./auth/OAuthConsent', () => ({ OAuthConsent: 'OAuthConsent' }))
vi.mock('./auth/recovery', () => ({ ConfirmRecoveryEmail: 'ConfirmRecoveryEmail', RecoverPasswordForm: 'RecoverPasswordForm' }))
vi.mock('./components/MainScreen', () => ({ MainScreen: 'MainScreen' }))
vi.mock('./components/ui', () => ({ CheckPageButton: 'CheckPageButton' }))
vi.mock('./pwa/UpdatePrompt', () => ({ UpdatePrompt: 'UpdatePrompt' }))

const proof = 'a'.repeat(43)
const me = { id: 'right-user' } as UserDto
type HostElement = ReactElement<Record<string, unknown>>
function render(): HostElement {
  host.position = 0; host.effectPosition = 0
  const app = App() as ReactElement<{ children: ReactElement[] }>
  const live = app.props.children[0]!.type as () => HostElement
  return live()
}
async function effects() {
  for (const pending of host.pending.splice(0)) pending()
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
}
function visit(path: string) {
  let url = new URL(path, 'https://tasks.example.test')
  vi.stubGlobal('window', {
    get location() { return { pathname: url.pathname, search: url.search, hash: url.hash } },
    history: { replaceState: vi.fn((_state, _unused, path: string) => { url = new URL(path, url) }) },
  })
}
function call(view: HostElement, name: string, ...args: unknown[]) { (view.props[name] as (...args: unknown[]) => void)(...args) }

beforeEach(() => {
  host.states = []; host.position = 0; host.effectPosition = 0; host.effects = []; host.pending = []; host.unauthorized = null
  vi.clearAllMocks()
  host.me.mockResolvedValue({ me }); host.loadWorkspace.mockResolvedValue({ me }); host.synchronize.mockResolvedValue(undefined)
})
afterEach(() => { for (const effect of host.effects) effect.cleanup?.(); vi.unstubAllGlobals() })

describe('public auth host routing', () => {
  it('does not announce an expired session when the initial anonymous requests return 401', async () => {
    visit('/')
    host.me.mockImplementationOnce(async () => { host.unauthorized?.(true); throw 'unauthorized' })
    render()
    await effects()
    const login = render()
    expect(login.type).toBe('LoginPage')
    expect(login.props.notice).toBeNull()
  })

  it('announces expiry once a user was signed in, even with repeated unauthorized events', async () => {
    visit('/')
    render()
    await effects()
    expect(render().type).toBe('MainScreen')
    host.unauthorized?.(true)
    host.unauthorized?.(true)
    expect(render().props.notice).toMatch(/Сессия закончилась/)
  })

  it('opens password recovery without any session/workspace bootstrap and enters the new authenticated session on completion', async () => {
    visit(`/recover-password#token=${proof}`)
    const view = render()
    expect(view.type).toBe('RecoverPasswordForm')
    expect(view.props.token).toBe(proof)
    await effects()
    expect(host.synchronize).not.toHaveBeenCalled()
    expect(host.me).not.toHaveBeenCalled()
    expect(host.loadWorkspace).not.toHaveBeenCalled()
    call(view, 'onDone', me)
    const next = render()
    expect(next.type).toBe('MainScreen')
    expect(next.props.initialLoad).toBeUndefined()
    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe('/')
  })
  it('keeps missing recovery proof on its form rather than opening the private app', async () => {
    visit(`/recover-password?token=${proof}`)
    const view = render()
    expect(view.type).toBe('RecoverPasswordForm')
    expect(view.props.token).toBe('')
    await effects()
    expect(host.me).not.toHaveBeenCalled()
  })
  it('confirms with the current identity, preserving the proof through a required login and removing it on completion', async () => {
    visit(`/confirm-email#token=${proof}`)
    host.me.mockResolvedValue({ me: { id: 'current-other-user' } })
    render(); await effects()
    let view = render()
    expect(view.type).toBe('ConfirmRecoveryEmail')
    expect(view.props.userId).toBe('current-other-user')
    expect(host.loadWorkspace).not.toHaveBeenCalled()
    call(view, 'onRequireSignIn')
    view = render()
    expect(view.type).toBe('LoginPage')
    expect(window.location.hash).toBe(`#token=${proof}`)
    call(view, 'onSignedIn', me)
    view = render()
    expect(view.type).toBe('ConfirmRecoveryEmail')
    expect(view.props.userId).toBe(me.id)
    expect(view.props.token).toBe(proof)
    call(view, 'onDone')
    expect(render().type).toBe('MainScreen')
    expect(window.location.hash).toBe('')
    expect(window.location.search).toBe('?s=settings')
  })
  it('allows an anonymous confirmation link to request login without losing its fragment', async () => {
    visit(`/confirm-email#token=${proof}`)
    host.me.mockRejectedValue('unauthorized')
    render(); await effects()
    let view = render()
    expect(view.type).toBe('ConfirmRecoveryEmail')
    expect(view.props.userId).toBeUndefined()
    call(view, 'onRequireSignIn')
    view = render()
    expect(view.type).toBe('LoginPage')
    call(view, 'onSignedIn', me)
    expect(render().props.token).toBe(proof)
  })
  it('returns from a public recovery form to the regular bootstrap/login flow', async () => {
    visit(`/recover-password#token=${proof}`)
    const view = render(); await effects()
    call(view, 'onBack')
    render(); await effects()
    expect(render().type).toBe('MainScreen')
    expect(host.me).toHaveBeenCalledTimes(1)
    expect(window.location.hash).toBe('')
  })
  it('shows the successful password-change notice after MainScreen, retaining it through late unauthorized notifications', async () => {
    visit('/')
    render(); await effects()
    const view = render()
    expect(view.type).toBe('MainScreen')
    call(view, 'onSignedOut', 'password-changed')
    expect(render().props.notice).toBe('Пароль изменён. Войдите снова с новым паролем.')
    host.unauthorized?.(true)
    expect(render().props.notice).toBe('Пароль изменён. Войдите снова с новым паролем.')
  })
  it.each([['/invite/legacy', 'InvitePage'], ['/password/legacy', 'PasswordPage']])('preserves %s without session probes', async (path, name) => {
    visit(path)
    expect(render().type).toBe(name)
    await effects()
    expect(host.me).not.toHaveBeenCalled()
    expect(host.loadWorkspace).not.toHaveBeenCalled()
  })
  it('preserves OAuth consent and its request id after normal authentication', async () => {
    visit('/oauth/consent?request=oauth-1')
    render(); await effects()
    const view = render()
    expect(view.type).toBe('OAuthConsent')
    expect(view.props.requestId).toBe('oauth-1')
  })
})
