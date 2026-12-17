import type { UserDto } from '@task-manager/shared/model'
import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../../api/http'
import type { OwnPasswordChanged, OwnPasswordClient } from './api'
import { OwnPasswordFlow, ownPasswordProblem } from './flow'

const success: OwnPasswordChanged = { ok: true, reauthenticationRequired: true }
const values = { currentPassword: 'old password', newPassword: 'a new password', repeatPassword: 'a new password', factor: { code: '123456' } }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
function fixture(totpEnabled = true) {
  let stamp = 'authority-a', epoch = 'epoch-a'
  const listeners = new Set<() => void>()
  const client: OwnPasswordClient = {
    stamp: () => stamp, epoch: () => epoch, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    me: vi.fn(async () => ({ id: 'own', login: 'own.login', disabled: false }) as UserDto),
    status: vi.fn(async () => ({ passwordSet: true, totpEnabled })), change: vi.fn(async () => success), end: vi.fn(),
  }
  const onRequireSignIn = vi.fn()
  const flow = new OwnPasswordFlow(client, 'own', onRequireSignIn)
  return { client, flow, onRequireSignIn, emit: () => listeners.forEach(listener => listener()), switch: () => { stamp = 'authority-b'; epoch = 'epoch-b' } }
}
describe('own password headless flow', () => {
  it.each(['me', 'status'] as const)('reports read-only %s loading failure without claiming a password mutation', async operation => {
    const f = fixture(); vi.mocked(f.client[operation]).mockRejectedValue(new Error('network'))
    await f.flow.open()
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'failed', issue: { kind: 'unavailable' } })
    expect(f.flow.getSnapshot().issue?.message).toContain('загрузить состояние')
    expect(f.client.change).not.toHaveBeenCalled(); expect(f.onRequireSignIn).not.toHaveBeenCalled(); expect(f.client.end).not.toHaveBeenCalled()
  })
  it('checks self, confirms response, publishes once before synchronous unmount, ends captured epoch', async () => {
    const f = fixture(), order: string[] = []
    f.onRequireSignIn.mockImplementation(() => { order.push('notice') })
    vi.mocked(f.client.end).mockImplementation(() => { order.push('end'); f.flow.close() })
    await f.flow.open(); await f.flow.submit(values); await f.flow.submit(values)
    expect(f.client.change).toHaveBeenCalledExactlyOnceWith({ currentPassword: values.currentPassword, newPassword: values.newPassword, code: '123456' }, expect.any(Function))
    expect(f.onRequireSignIn).toHaveBeenCalledExactlyOnceWith('password-changed')
    expect(f.client.end).toHaveBeenCalledExactlyOnceWith('epoch-a')
    expect(order).toEqual(['notice', 'end'])
    expect(JSON.stringify(f.flow.getSnapshot())).not.toContain(values.currentPassword)
    expect(f.flow.getSnapshot().login).toBeUndefined()
  })
  it('does not end a new session begun by the public outcome callback', async () => {
    const f = fixture()
    f.onRequireSignIn.mockImplementation(() => f.switch())
    await f.flow.open(); await f.flow.submit(values)
    expect(f.onRequireSignIn).toHaveBeenCalledOnce(); expect(f.client.end).not.toHaveBeenCalled()
  })
  it('rechecks authority after notifying state subscribers and before publishing the public outcome', async () => {
    const f = fixture()
    f.flow.subscribe(() => { if (f.flow.getSnapshot().phase === 'done') f.switch() })
    await f.flow.open(); await f.flow.submit(values)
    expect(f.onRequireSignIn).not.toHaveBeenCalled(); expect(f.client.end).not.toHaveBeenCalled()
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'login', login: undefined })
  })
  it.each(['invalid_credentials', 'invalid_code', 'weak_password', 'validation'] as const)('keeps form on400 %s without ending session', async code => {
    const f = fixture(); vi.mocked(f.client.change).mockRejectedValue(new ApiRequestError(400, { error: code }))
    await f.flow.open(); await f.flow.submit(values)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'form', busy: false, login: 'own.login' })
    expect(f.client.end).not.toHaveBeenCalled(); expect(f.onRequireSignIn).not.toHaveBeenCalled()
  })
  it('blocks retries until retryAt, then permits a deliberate submit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const f = fixture(); vi.mocked(f.client.change).mockRejectedValueOnce(new ApiRequestError(429, { error: 'throttled', retryAfterMs: 5000 }))
      await f.flow.open(); await f.flow.submit(values); await f.flow.submit(values)
      expect(f.client.change).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 5001); await f.flow.submit(values)
      expect(f.client.change).toHaveBeenCalledTimes(2); expect(f.onRequireSignIn).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })
  it.each([new Error('network'), new ApiRequestError(500, { error: 'internal' })])('fails closed for unknown result and never repeats POST', async error => {
    const f = fixture(); vi.mocked(f.client.change).mockRejectedValue(error)
    await f.flow.open(); await f.flow.submit(values); await f.flow.submit(values)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'failed', issue: { kind: 'uncertain' } })
    expect(f.flow.getSnapshot().status).toBeUndefined(); expect(f.flow.getSnapshot().login).toBeUndefined()
    expect(f.client.change).toHaveBeenCalledOnce(); expect(f.client.end).not.toHaveBeenCalled(); expect(f.onRequireSignIn).not.toHaveBeenCalled()
  })
  it('never interprets401 as success', async () => {
    const f = fixture(); vi.mocked(f.client.change).mockRejectedValue(new ApiRequestError(401, { error: 'unauthorized' }))
    await f.flow.open(); await f.flow.submit(values)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'login', issue: { kind: 'auth' } })
    expect(f.onRequireSignIn).not.toHaveBeenCalled(); expect(f.client.end).not.toHaveBeenCalled()
  })
  it('rejects malformed successful payload even from an injected client', async () => {
    const f = fixture(); vi.mocked(f.client.change).mockResolvedValue({ ok: true } as OwnPasswordChanged)
    await f.flow.open(); await f.flow.submit(values)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'failed', issue: { kind: 'uncertain' } })
    expect(f.onRequireSignIn).not.toHaveBeenCalled(); expect(f.client.end).not.toHaveBeenCalled()
  })
  it('keeps the current form generation and drafts across unrelated content notifications', async () => {
    const f = fixture()
    await f.flow.open()
    const state = f.flow.getSnapshot()
    f.emit()
    expect(f.flow.getSnapshot()).toBe(state)
    expect(f.client.me).toHaveBeenCalledOnce(); expect(f.client.status).toHaveBeenCalledOnce()
  })
  it('preserves the pending effect across content notifications and publishes its confirmed outcome once', async () => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce())
    const state = f.flow.getSnapshot()
    f.emit(); f.emit()
    expect(f.flow.getSnapshot()).toBe(state)
    await f.flow.submit(values)
    pending.resolve(success); await submitted
    expect(f.client.change).toHaveBeenCalledOnce()
    expect(f.onRequireSignIn).toHaveBeenCalledExactlyOnceWith('password-changed')
    expect(f.client.end).toHaveBeenCalledExactlyOnceWith('epoch-a')
  })
  it('publishes a confirmed committed outcome after its screen closes without restoring private state', async () => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce())
    f.flow.close()
    const closed = f.flow.getSnapshot()
    expect(closed.login).toBeUndefined(); expect(closed.status).toBeUndefined()
    pending.resolve(success); await submitted
    expect(f.flow.getSnapshot()).toBe(closed)
    expect(f.onRequireSignIn).toHaveBeenCalledExactlyOnceWith('password-changed')
    expect(f.client.end).toHaveBeenCalledExactlyOnceWith('epoch-a')
  })
  it.each(['authority', 'closed-authority'] as const)('ignores late success after %s boundary', async boundary => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce())
    if (boundary === 'closed-authority') f.flow.close()
    f.switch(); f.emit()
    expect(f.flow.getSnapshot().login).toBeUndefined()
    pending.resolve(success); await submitted
    expect(f.client.end).not.toHaveBeenCalled(); expect(f.onRequireSignIn).not.toHaveBeenCalled()
  })
  it.each([new Error('network'), new ApiRequestError(401, { error: 'unauthorized' }), { ok: true }])('never publishes an unconfirmed result after close: %s', async result => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce())
    f.flow.close()
    const closed = f.flow.getSnapshot()
    if (result instanceof Error) pending.reject(result); else pending.resolve(result as OwnPasswordChanged)
    await submitted
    expect(f.flow.getSnapshot()).toBe(closed)
    expect(f.client.end).not.toHaveBeenCalled(); expect(f.onRequireSignIn).not.toHaveBeenCalled()
  })
  it('detects an authority change even if no subscription event was delivered', async () => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce())
    f.switch(); pending.resolve(success); await submitted
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'login', login: undefined })
    expect(f.client.end).not.toHaveBeenCalled()
  })
  it('guards duplicate submit and checks self immediately before POST', async () => {
    const f = fixture(), pending = deferred<OwnPasswordChanged>()
    vi.mocked(f.client.change).mockReturnValue(pending.promise)
    await f.flow.open(); const submitted = f.flow.submit(values); await f.flow.submit(values)
    await vi.waitFor(() => expect(f.client.change).toHaveBeenCalledOnce()); pending.resolve(success); await submitted
    const other = fixture(); await other.flow.open()
    vi.mocked(other.client.me).mockResolvedValue({ id: 'foreign', login: 'foreign' } as UserDto)
    await other.flow.submit(values)
    expect(other.client.change).not.toHaveBeenCalled(); expect(other.flow.getSnapshot()).toMatchObject({ phase: 'login', login: undefined })
  })
  it('handles no-password and factor-free accounts without manufacturing factors', async () => {
    const f = fixture(false); await f.flow.open(); await f.flow.submit({ ...values, factor: undefined })
    expect(f.client.change).toHaveBeenCalledExactlyOnceWith({ currentPassword: values.currentPassword, newPassword: values.newPassword }, expect.any(Function))
    const blocked = fixture(); vi.mocked(blocked.client.status).mockResolvedValue({ passwordSet: false, totpEnabled: true })
    await blocked.flow.open(); await blocked.flow.submit(values)
    expect(blocked.flow.getSnapshot().phase).toBe('forbidden'); expect(blocked.client.change).not.toHaveBeenCalled()
  })
  it('validates code-point policy, equal login, repeat and factor locally', async () => {
    expect(ownPasswordProblem('😀'.repeat(9), '😀'.repeat(9), 'own')).not.toBeNull()
    expect(ownPasswordProblem('😀'.repeat(10), '😀'.repeat(10), 'own')).toBeNull()
    expect(ownPasswordProblem('😀'.repeat(256), '😀'.repeat(256), 'own')).toBeNull()
    expect(ownPasswordProblem('😀'.repeat(257), '😀'.repeat(257), 'own')).not.toBeNull()
    expect(ownPasswordProblem(' OWN.LOGIN ', ' OWN.LOGIN ', 'own.login')).not.toBeNull()
    const f = fixture(); await f.flow.open(); await f.flow.submit({ ...values, factor: undefined })
    expect(f.client.change).not.toHaveBeenCalled(); expect(f.flow.getSnapshot().issue?.kind).toBe('validation')
  })
})
