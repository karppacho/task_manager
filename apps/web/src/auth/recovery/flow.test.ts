import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RecoveryEmailStatus, UserDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../../api/http'
import { recoveryApi, type RecoveryClient } from './api'
import { beginAuthPause, finishAuthPause } from '../../pwa/authPause'
import { sessionEpoch, sessionRevision } from '../../pwa/session'
import { factorProblem, PasswordRecoveryFlow, PasswordRequestFlow, RecoveryEmailFlow, recoveryIssue, recoveryPasswordProblem } from './flow'

const token = 'a'.repeat(43)
const user: UserDto = {
  id: '42000000-0000-4000-8000-000000000001', login: 'anna.vetrova', firstName: 'Анна', lastName: 'Ветрова', role: 'member', managerId: null,
  jobTitle: '', positionId: null, unitId: null, officeId: null, phone: null, email: null, lastLoginAt: null, isAdmin: false,
  disabled: false, avatarVersion: null, divisionScope: 'unspecified', divisionIds: [], headedUnitIds: [], workSchedule: null,
}
const status: RecoveryEmailStatus = { configured: true, verifiedEmail: 'old@example.invalid', verifiedAt: '2026-11-12T12:00:00Z', pendingEmail: 'new@example.invalid', expiresAt: '2026-11-12T12:30:00Z' }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const error = (code: ConstructorParameters<typeof ApiRequestError>[1]['error'], status = 400, retryAfterMs?: number) => new ApiRequestError(status, { error: code, retryAfterMs })
function setup() {
  let stamp = 'session-a'
  const listeners = new Set<(source?: object) => void>()
  const client = {
    stamp: () => stamp,
    subscribe: (listener: (source?: object) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    changed: vi.fn((source?: object) => { for (const listener of [...listeners]) listener(source) }),
    me: vi.fn(async () => user), emailStatus: vi.fn(async () => ({ ...status })),
    requestPassword: vi.fn<RecoveryClient['requestPassword']>(async () => ({ accepted: true })),
    inspectPassword: vi.fn<RecoveryClient['inspectPassword']>(async () => ({ login: user.login, expiresAt: status.expiresAt! })),
    confirmPassword: vi.fn<RecoveryClient['confirmPassword']>(async () => ({ me: user })),
    requestEmail: vi.fn<RecoveryClient['requestEmail']>(async () => ({ accepted: true, expiresAt: status.expiresAt! })),
    removeEmail: vi.fn<RecoveryClient['removeEmail']>(async () => {}), confirmEmail: vi.fn<RecoveryClient['confirmEmail']>(async () => {}),
  }
  return { client, changeSession: () => { stamp += '-next'; client.changed() } }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('recovery input and safe error rules', () => {
  it('keeps JS length policy, login comparison, repeat and maximum length', () => {
    expect(recoveryPasswordProblem('😀'.repeat(5), '😀'.repeat(5), 'anna')).toBeNull()
    expect(recoveryPasswordProblem('123456789', '123456789', 'anna')).toContain('10')
    expect(recoveryPasswordProblem('a'.repeat(257), 'a'.repeat(257), 'anna')).toContain('256')
    expect(recoveryPasswordProblem(' ANNA.VETROVA ', ' ANNA.VETROVA ', user.login)).toContain('логином')
    expect(recoveryPasswordProblem('good-password', 'other-password', 'anna')).toContain('совпадают')
  })
  it('requires exactly one current second factor', () => {
    expect(factorProblem({ code: '123456' })).toBeNull()
    expect(factorProblem({ recoveryCode: ' backup ' })).toBeNull()
    expect(factorProblem({ code: '12345' })).toContain('6')
    expect(factorProblem({ recoveryCode: ' ' })).toBeTruthy()
    expect(factorProblem({ code: '123456', recoveryCode: 'backup' } as never)).toContain('один')
  })
  it('does not expose transport/server messages or proof data', () => {
    expect(JSON.stringify(recoveryIssue(new Error('secret-token')))).not.toContain('secret-token')
    expect(recoveryIssue(new ApiRequestError(503, { error: 'unavailable', message: 'smtp-secret' })).message).not.toContain('smtp-secret')
  })
})

describe('public password recovery', () => {
  it('shows the same accepted result without account or delivery information', async () => {
    const { client } = setup(), flow = new PasswordRequestFlow(client)
    flow.open(); await flow.submit('person@example.invalid')
    expect(flow.getSnapshot()).toMatchObject({ phase: 'accepted', busy: false })
    expect(flow.getSnapshot()).not.toHaveProperty('expiresAt')
    flow.again(); expect(flow.getSnapshot().phase).toBe('form')
    flow.close()
  })
  it('guards double click and discards an accepted response after close', async () => {
    const { client } = setup(), wait = deferred<{ accepted: true }>(), flow = new PasswordRequestFlow(client)
    client.requestPassword.mockReturnValue(wait.promise); flow.open()
    const sent = flow.submit('person@example.invalid'); await flow.submit('person@example.invalid')
    flow.close(); const closed = flow.getSnapshot(); wait.resolve({ accepted: true }); await sent
    expect(client.requestPassword).toHaveBeenCalledTimes(1); expect(flow.getSnapshot()).toBe(closed)
  })
  it('honours actual retryAfterMs rather than an invented fixed minute', async () => {
    vi.useFakeTimers(); const { client } = setup(), flow = new PasswordRequestFlow(client)
    client.requestPassword.mockRejectedValueOnce(error('throttled', 429, 2500)); flow.open()
    await flow.submit('person@example.invalid'); await flow.submit('person@example.invalid')
    expect(client.requestPassword).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2500); await flow.submit('person@example.invalid')
    expect(client.requestPassword).toHaveBeenCalledTimes(2); flow.close()
  })
})

describe('proof-bound password flow', () => {
  it('retains factor retry across actual auth-pause prepare/finish without mistaking it for revocation', async () => {
    const items = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() { return items.size }, key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => items.set(key, value), removeItem: (key: string) => items.delete(key),
    })
    const { client } = setup()
    client.stamp = recoveryApi.stamp
    const flow = new PasswordRecoveryFlow(client, token), before = sessionRevision()
    client.confirmPassword.mockImplementationOnce(async () => {
      const pause = beginAuthPause(sessionEpoch()); finishAuthPause(pause)
      throw error('invalid_code')
    })
    await flow.open(); await flow.confirm('good-password', 'good-password', { code: '000000' })
    expect(sessionRevision()).not.toBe(before)
    expect(sessionRevision().split('|')[0]).toBe(before.split('|')[0])
    expect(flow.getSnapshot()).toMatchObject({ phase: 'form', issue: { kind: 'code' } })
    await flow.confirm('good-password', 'good-password', { recoveryCode: 'backup' })
    expect(flow.getSnapshot().phase).toBe('done'); flow.close()
  })
  it.each(['', 'bad-token'])('treats malformed proof as generic invalid without an API call: %s', async value => {
    const { client } = setup(), flow = new PasswordRecoveryFlow(client, value)
    await flow.open(); expect(flow.getSnapshot().phase).toBe('invalid'); expect(client.inspectPassword).not.toHaveBeenCalled(); flow.close()
  })
  it('keeps its own SESSION_START success and passes the new signed-in user only while current', async () => {
    const { client, changeSession } = setup(), flow = new PasswordRecoveryFlow(client, token)
    client.confirmPassword.mockImplementation(async () => { changeSession(); return { me: user } })
    await flow.open(); await flow.confirm('good-password', 'good-password', { code: '123456' })
    expect(flow.getSnapshot().phase).toBe('done'); expect(flow.completedMe()).toEqual(user)
    changeSession(); expect(flow.completedMe()).toBeUndefined(); flow.close()
  })
  it('clears identity while a session changes during confirmation and never accepts a rejected foreign session', async () => {
    const { client, changeSession } = setup(), flow = new PasswordRecoveryFlow(client, token), wait = deferred<{ me: UserDto }>()
    client.confirmPassword.mockReturnValue(wait.promise); await flow.open()
    const sent = flow.confirm('good-password', 'good-password', { code: '123456' }); changeSession()
    expect(flow.getSnapshot().info).toBeUndefined()
    wait.reject(error('actor_changed', 409)); await sent
    expect(flow.getSnapshot().phase).toBe('failed'); expect(flow.completedMe()).toBeUndefined(); flow.close()
  })
  it('prevents duplicate confirm and discards a late result after replacement/unmount', async () => {
    const { client } = setup(), flow = new PasswordRecoveryFlow(client, token), wait = deferred<{ me: UserDto }>()
    client.confirmPassword.mockReturnValue(wait.promise); await flow.open()
    const sent = flow.confirm('good-password', 'good-password', { recoveryCode: 'backup' })
    await flow.confirm('good-password', 'good-password', { code: '123456' }); flow.close()
    const closed = flow.getSnapshot(); wait.resolve({ me: user }); await sent
    expect(client.confirmPassword).toHaveBeenCalledTimes(1); expect(flow.getSnapshot()).toBe(closed)
  })
  it('suppresses a late inspect from the previous proof while the replacement proof can load', async () => {
    const { client } = setup(), old = new PasswordRecoveryFlow(client, token), wait = deferred<{ login: string; expiresAt: string }>()
    client.inspectPassword.mockReturnValueOnce(wait.promise)
    const loading = old.open(); old.close()
    const next = new PasswordRecoveryFlow(client, 'b'.repeat(43)); await next.open()
    wait.resolve({ login: 'old-private-login', expiresAt: status.expiresAt! }); await loading
    expect(next.getSnapshot().info?.login).toBe(user.login); expect(old.getSnapshot().info).toBeUndefined(); next.close()
  })
  it('keeps an invalid factor retry but makes expired/used/exhausted proof terminal', async () => {
    const { client } = setup(), flow = new PasswordRecoveryFlow(client, token)
    await flow.open(); client.confirmPassword.mockRejectedValueOnce(error('invalid_code'))
    await flow.confirm('good-password', 'good-password', { code: '000000' }); expect(flow.getSnapshot().phase).toBe('form')
    client.confirmPassword.mockRejectedValueOnce(error('invite_invalid', 410))
    await flow.confirm('good-password', 'good-password', { code: '000000' }); expect(flow.getSnapshot()).toMatchObject({ phase: 'invalid', info: undefined })
    await flow.confirm('good-password', 'good-password', { code: '123456' }); expect(client.confirmPassword).toHaveBeenCalledTimes(2); flow.close()
  })
})

describe('own private recovery email', () => {
  it('does not inspect or reveal private information without an authenticated userId', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, undefined, token)
    await flow.open(); expect(flow.getSnapshot().phase).toBe('login'); expect(client.me).not.toHaveBeenCalled(); expect(client.emailStatus).not.toHaveBeenCalled(); flow.close()
  })
  it('checks own identity before reading status, including disabled identities', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, 'someone-else')
    await flow.open(); expect(client.emailStatus).not.toHaveBeenCalled(); expect(flow.getSnapshot()).toMatchObject({ phase: 'login', status: undefined, me: undefined }); flow.close()
    client.me.mockResolvedValueOnce({ ...user, disabled: true })
    const disabled = new RecoveryEmailFlow(client, user.id); await disabled.open(); expect(client.emailStatus).not.toHaveBeenCalled(); disabled.close()
  })
  it('clears private state immediately on invalidation and discards an old read', async () => {
    const { client, changeSession } = setup(), flow = new RecoveryEmailFlow(client, user.id), wait = deferred<RecoveryEmailStatus>()
    await flow.open(); client.emailStatus.mockReturnValueOnce(wait.promise)
    const old = flow.load(); await flush(); client.me.mockRejectedValueOnce(error('unauthorized', 401)); changeSession()
    expect(flow.getSnapshot().status).toBeUndefined(); await flush()
    wait.resolve(status); await old
    expect(flow.getSnapshot()).toMatchObject({ phase: 'login', status: undefined, me: undefined }); flow.close()
  })
  it('checks fresh access before effects and forbids revoked identity without submitting', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id)
    await flow.open(); await flow.load('remove'); client.me.mockRejectedValueOnce(error('forbidden', 403))
    await flow.mutate('remove', { factor: { code: '123456' } })
    expect(client.removeEmail).not.toHaveBeenCalled(); expect(flow.getSnapshot().status).toBeUndefined(); flow.close()
  })
  it('allows removal when sending is unconfigured but blocks requesting a new address', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id)
    client.emailStatus.mockResolvedValue({ ...status, configured: false }); await flow.open(); await flow.load('edit')
    await flow.mutate('request', { email: 'new@example.invalid', factor: { code: '123456' } }); expect(client.requestEmail).not.toHaveBeenCalled()
    await flow.load('remove'); await flow.mutate('remove', { factor: { recoveryCode: 'backup' } }); expect(client.removeEmail).toHaveBeenCalledExactlyOnceWith({ recoveryCode: 'backup' }); flow.close()
  })
  it('allows confirmation of an already sent proof even when transport is unconfigured', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id, token)
    client.emailStatus.mockResolvedValue({ ...status, configured: false }); await flow.open(); await flow.mutate('confirm')
    expect(client.confirmEmail).toHaveBeenCalledExactlyOnceWith(token); expect(flow.getSnapshot().phase).toBe('done'); flow.close()
  })
  it('retains old verified alongside pending and prefills resend only from fresh own status', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id)
    await flow.open(); expect(flow.getSnapshot().status).toMatchObject(status)
    client.emailStatus.mockResolvedValue({ ...status, pendingEmail: 'latest@example.invalid' })
    await flow.load('edit', undefined, true); expect(flow.getSnapshot().draftEmail).toBe('latest@example.invalid'); flow.close()
  })
  it('requires a fresh current factor for a resend, not a hidden automatic send', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id)
    await flow.open(); await flow.load('edit', undefined, true)
    expect(client.requestEmail).not.toHaveBeenCalled()
    await flow.mutate('request', { email: status.pendingEmail!, factor: { code: '' } }); expect(client.requestEmail).not.toHaveBeenCalled(); flow.close()
  })
  it('guards double submission even before the fresh-access request resolves', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id), wait = deferred<UserDto>()
    await flow.open(); await flow.load('remove'); client.me.mockReturnValueOnce(wait.promise)
    const sent = flow.mutate('remove', { factor: { code: '123456' } }); await flow.mutate('remove', { factor: { code: '123456' } })
    wait.resolve(user); await sent; expect(client.removeEmail).toHaveBeenCalledTimes(1); flow.close()
  })
  it('refreshes other own slots on a successful effect after its source unmounts', async () => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id), wait = deferred<void>()
    client.removeEmail.mockReturnValue(wait.promise); await flow.open(); await flow.load('remove')
    const sent = flow.mutate('remove', { factor: { code: '123456' } }); await flush(); flow.close()
    const closed = flow.getSnapshot(); const other = new RecoveryEmailFlow(client, user.id); await other.open(); const reads = client.emailStatus.mock.calls.length
    wait.resolve(); await sent; await flush()
    expect(client.changed).toHaveBeenCalledWith(flow); expect(client.emailStatus.mock.calls.length).toBeGreaterThan(reads); expect(flow.getSnapshot()).toBe(closed); other.close()
  })
  it.each(['invite_invalid', 'forbidden', 'conflict', 'unavailable'] as const)('clears private payload on %s after confirm', async code => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id, token)
    client.confirmEmail.mockRejectedValueOnce(error(code)); await flow.open(); await flow.mutate('confirm')
    expect(flow.getSnapshot().status).toBeUndefined(); expect(flow.getSnapshot().me).toBeUndefined(); expect(flow.getSnapshot().phase).not.toBe('done'); flow.close()
  })
  it.each(['', 'invalid'])('rejects malformed email proof before private reads: %s', async value => {
    const { client } = setup(), flow = new RecoveryEmailFlow(client, user.id, value)
    await flow.open(); expect(flow.getSnapshot().phase).toBe('invalid'); expect(client.me).not.toHaveBeenCalled(); flow.close()
  })
})
