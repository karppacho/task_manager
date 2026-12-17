import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../api/http'
import { company, ownerId, annaId, pavelId, irinaId } from './ownershipTestSupport'
import { UsersAccessFlow } from './usersAccessFlow'
import type { AccessData } from './usersAccessModel'
import type { UsersAccessClient } from './usersAccessApi'

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const flush = async () => { await Promise.resolve(); await Promise.resolve() }
const failed = (status = 403) => new ApiRequestError(status, { error: status === 403 ? 'forbidden' : 'conflict' })
function setup() {
  const users = company(), data: AccessData = { viewer: users[0]!, rows: users.map(user => ({ user, signInSet: true })), invites: [] }
  const client = { read: vi.fn<UsersAccessClient['read']>(async () => structuredClone(data)), execute: vi.fn<UsersAccessClient['execute']>(async () => undefined) }
  const changed = vi.fn(async () => {}), flow = new UsersAccessFlow(client, ownerId, changed)
  return { data, client, changed, flow }
}
async function prepared(action: 'sessions' | 'password' | 'grant' | 'invite' = 'sessions') {
  const context = setup(); await context.flow.open(); await context.flow.prepare({ action, userId: action === 'invite' ? undefined : pavelId })
  return { ...context, key: context.flow.getSnapshot().dialog!.key }
}
describe('users registry read and mutation lifecycle', () => {
  it('keeps a prepared invitation mounted across ordinary workspace refreshes', async () => {
    const { flow, data } = await prepared('invite')
    const dialog = flow.getSnapshot().dialog, rows = flow.getSnapshot().data
    data.rows[1]!.user.firstName = 'Обновлено'
    const refresh = flow.open()
    expect(flow.getSnapshot().dialog).toBe(dialog)
    expect(flow.getSnapshot().data).toBe(rows)
    await refresh
    expect(flow.getSnapshot().dialog).toBe(dialog)
    expect(flow.getSnapshot().data?.rows[1]!.user.firstName).toBe('Обновлено')
  })
  it('keeps the pending password operation and publishes its receipt after repeated workspace refreshes', async () => {
    const { flow, client, changed, key } = await prepared('password')
    const waiting = deferred<Awaited<ReturnType<UsersAccessClient['execute']>>>()
    client.execute.mockReturnValueOnce(waiting.promise)
    const pending = flow.execute(key); await flush()
    await flow.open(); await flow.open()
    expect(flow.getSnapshot().dialog).toMatchObject({ key, busy: true, phase: 'confirm' })
    const link = { inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' }
    waiting.resolve(link); await pending
    expect(flow.getSnapshot().dialog).toMatchObject({ key, phase: 'success', busy: false, result: link })
    await flow.open()
    expect(flow.getSnapshot().dialog?.result).toEqual(link)
    expect(client.execute).toHaveBeenCalledTimes(1); expect(changed).toHaveBeenCalledTimes(1)
  })
  it('ignores an older background registry response without invalidating a prepared dialog', async () => {
    const { flow, client, data } = await prepared('invite'), old = deferred<AccessData>()
    client.read.mockReturnValueOnce(old.promise)
    const refresh = flow.open(), dialog = flow.getSnapshot().dialog
    data.rows = data.rows.slice(0, 2); await flow.open()
    old.resolve({ ...data, rows: company().map(user => ({ user, signInSet: true })) }); await refresh
    expect(flow.getSnapshot().data?.rows).toHaveLength(2)
    expect(flow.getSnapshot().dialog).toBe(dialog)
  })
  it('keeps the prepared form on a transient background read failure', async () => {
    const { flow, client } = await prepared('invite'), dialog = flow.getSnapshot().dialog
    client.read.mockRejectedValueOnce(new TypeError('offline')); await flow.open()
    expect(flow.getSnapshot().dialog).toBe(dialog)
    expect(flow.getSnapshot().data).toBeDefined()
    expect(flow.getSnapshot().refreshError).toBeTruthy()
  })
  it('drops a committed secret when the caller reports a new authority context', async () => {
    const { flow, client, key } = await prepared('password')
    client.execute.mockResolvedValueOnce({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' })
    await flow.execute(key)
    expect(flow.getSnapshot().dialog?.result).toBeDefined()
    const refresh = flow.open('changed-rights')
    expect(flow.getSnapshot().dialog).toBeUndefined()
    expect(flow.getSnapshot().data).toBeUndefined()
    await refresh
  })
  it('drops a committed secret when a background read discovers changed authority', async () => {
    const { flow, client, data, key } = await prepared('password')
    client.execute.mockResolvedValueOnce({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' })
    await flow.execute(key)
    data.viewer = { ...data.viewer, role: 'member', isAdmin: true }
    await flow.open()
    expect(flow.getSnapshot().data?.viewer.role).toBe('member')
    expect(flow.getSnapshot().dialog).toBeUndefined()
  })
  it('drops a secret if a newer authority read overtakes the post-commit registry load', async () => {
    const { flow, client, changed, data, key } = await prepared('password'), old = deferred<AccessData>()
    const previous = structuredClone(data)
    client.execute.mockResolvedValueOnce({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' })
    changed.mockImplementationOnce(async () => { client.read.mockReturnValueOnce(old.promise) })
    const pending = flow.execute(key)
    await vi.waitFor(() => expect(flow.getSnapshot().phase).toBe('loading'))
    expect(flow.getSnapshot().dialog?.phase).toBe('success')
    data.viewer = { ...data.viewer, role: 'member', isAdmin: false, rights: ['block'] }
    await flow.open()
    expect(flow.getSnapshot().data?.viewer.isAdmin).toBe(false)
    expect(flow.getSnapshot().dialog).toBeUndefined()
    old.resolve(previous); await pending
    expect(flow.getSnapshot().dialog).toBeUndefined()
    expect(flow.getSnapshot().data?.viewer.isAdmin).toBe(false)
  })
  it('drops a secret after post-commit loading failed and a retry discovers lost authority', async () => {
    const { flow, client, changed, data, key } = await prepared('password')
    client.execute.mockResolvedValueOnce({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' })
    changed.mockImplementationOnce(async () => { client.read.mockRejectedValueOnce(new TypeError('offline')) })
    await flow.execute(key)
    expect(flow.getSnapshot()).toMatchObject({ data: undefined, dialog: { phase: 'success' } })
    data.viewer = { ...data.viewer, role: 'member', isAdmin: false, rights: ['block'] }
    await flow.open()
    expect(flow.getSnapshot().dialog).toBeUndefined()
    expect(flow.getSnapshot().data?.viewer.isAdmin).toBe(false)
  })
  it('a background403 cancels late secret publication but still refreshes the committed effect once', async () => {
    const { flow, client, changed, key } = await prepared('password')
    const waiting = deferred<Awaited<ReturnType<UsersAccessClient['execute']>>>()
    client.execute.mockReturnValueOnce(waiting.promise)
    const pending = flow.execute(key); await flush()
    client.read.mockRejectedValueOnce(failed()); await flow.open()
    expect(flow.getSnapshot()).toMatchObject({ phase: 'forbidden', data: undefined, dialog: undefined })
    waiting.resolve({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' }); await pending
    expect(flow.getSnapshot().dialog).toBeUndefined()
    expect(changed).toHaveBeenCalledTimes(1); expect(client.execute).toHaveBeenCalledTimes(1)
  })
  it('suppresses a late secret response from the old authentication session', async () => {
    const { client, changed } = setup(); let session = 'first'
    const flow = new UsersAccessFlow(client, ownerId, changed, () => session)
    await flow.open(); await flow.prepare({ action: 'password', userId: pavelId })
    const waiting = deferred<Awaited<ReturnType<UsersAccessClient['execute']>>>()
    client.execute.mockReturnValueOnce(waiting.promise)
    const pending = flow.execute(flow.getSnapshot().dialog!.key); await flush()
    session = 'second'
    waiting.resolve({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' }); await pending
    expect(flow.getSnapshot().dialog).toBeUndefined()
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('discards an older read after a newer workspace invalidation', async () => {
    const { flow, client, data } = setup(), old = deferred<AccessData>()
    client.read.mockReturnValueOnce(old.promise)
    const opening = flow.open(); data.rows = data.rows.slice(0, 2); await flow.load()
    old.resolve({ ...data, rows: company().map(user => ({ user, signInSet: true })) }); await opening
    expect(flow.getSnapshot().data?.rows).toHaveLength(2)
  })
  it('clears all privileged rows and dialogs on a forbidden refresh', async () => {
    const { flow, client } = await prepared()
    client.read.mockRejectedValueOnce(failed()); await flow.load()
    expect(flow.getSnapshot()).toMatchObject({ phase: 'forbidden', data: undefined, dialog: undefined })
  })
  it('does not let an overlapping registry read restore rows after a fresh403', async () => {
    const { flow, client, data } = setup(), waiting = deferred<AccessData>()
    await flow.open(); client.read.mockReturnValueOnce(waiting.promise).mockRejectedValueOnce(failed())
    const reading = flow.load(); await flow.prepare({ action: 'sessions', userId: pavelId })
    waiting.resolve(data); await reading
    expect(flow.getSnapshot()).toMatchObject({ phase: 'forbidden', data: undefined, dialog: undefined })
  })
  it('does not publish a late read after disposal', async () => {
    const { flow, client, data } = setup(), waiting = deferred<AccessData>()
    client.read.mockReturnValueOnce(waiting.promise); const opening = flow.open(); flow.close()
    const stopped = flow.getSnapshot(); waiting.resolve(data); await opening
    expect(flow.getSnapshot()).toBe(stopped)
  })
  it('freshly checks the target before showing a form and rejects changed readiness before executing', async () => {
    const { flow, client, data, key } = await prepared('password')
    data.rows[2]!.signInSet = false
    await expect(flow.execute(key)).rejects.toThrow('второй фактор')
    expect(client.execute).not.toHaveBeenCalled(); expect(flow.getSnapshot().dialog?.phase).toBe('blocked')
    data.rows[3]!.user.disabled = true; await flow.prepare({ action: 'sessions', userId: irinaId })
    expect(flow.getSnapshot().dialog?.phase).toBe('blocked')
    expect(flow.getSnapshot().dialog?.target).toBeUndefined()
  })
  it('suppresses an old target preparation after selecting another target', async () => {
    const { flow, client, data } = setup(), waiting = deferred<AccessData>()
    await flow.open(); client.read.mockReturnValueOnce(waiting.promise)
    const old = flow.prepare({ action: 'sessions', userId: pavelId }); await flow.prepare({ action: 'password', userId: irinaId })
    waiting.resolve(data); await old
    expect(flow.getSnapshot().dialog?.command).toEqual({ action: 'password', userId: irinaId })
  })
  it('does not let a late close callback from a reused form close a newer dialog', async () => {
    const { flow, key } = await prepared('grant')
    flow.closeDialog(key); await flow.prepare({ action: 'password', userId: irinaId })
    const newer = flow.getSnapshot().dialog
    flow.closeDialog(key)
    expect(flow.getSnapshot().dialog).toBe(newer)
  })
  it('clears stale payloads when undisclosed target rights cause a server403', async () => {
    const { flow, client, changed, key } = await prepared()
    client.execute.mockRejectedValueOnce(failed())
    await expect(flow.execute(key)).rejects.toBeInstanceOf(ApiRequestError)
    expect(changed).not.toHaveBeenCalled(); expect(flow.getSnapshot()).toMatchObject({ phase: 'forbidden', data: undefined, dialog: undefined })
  })
  it('prevents a mutation if authority is revoked between the form and confirmation', async () => {
    const { flow, client, data, key } = await prepared('grant')
    data.viewer = { ...data.viewer, role: 'member', isAdmin: true }
    await expect(flow.execute(key)).rejects.toThrow('собственник')
    expect(client.execute).not.toHaveBeenCalled()
  })
  it('guards double submission while the fresh authorization read is pending', async () => {
    const { flow, client, data, key } = await prepared(), waiting = deferred<AccessData>()
    client.read.mockReturnValueOnce(waiting.promise)
    const first = flow.execute(key)
    await expect(flow.execute(key)).rejects.toThrow('уже выполняется')
    waiting.resolve(data); await first
    expect(client.execute).toHaveBeenCalledTimes(1)
  })
  it('cancels before the effect when the form closes during fresh authorization', async () => {
    const { flow, client, data, changed, key } = await prepared(), waiting = deferred<AccessData>()
    client.read.mockReturnValueOnce(waiting.promise)
    const pending = flow.execute(key); flow.closeDialog(); waiting.resolve(data)
    await expect(pending).rejects.toThrow('Окно закрыто')
    expect(client.execute).not.toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled()
  })
  it.each(['dialog', 'page'] as const)('refreshes a committed mutation after closing the %s without publishing late secret links', async closed => {
    const { flow, client, changed, key } = await prepared('password'), waiting = deferred<Awaited<ReturnType<UsersAccessClient['execute']>>>()
    client.execute.mockReturnValueOnce(waiting.promise)
    const pending = flow.execute(key); await flush()
    if (closed === 'dialog') flow.closeDialog(); else flow.close()
    waiting.resolve({ inviteUrl: 'https://example.invalid/synthetic', expiresAt: '2026-11-15T10:00:00Z' }); await pending
    expect(changed).toHaveBeenCalledTimes(1)
    if (closed === 'dialog') expect(flow.getSnapshot().dialog).toBeUndefined()
    else expect(flow.getSnapshot().dialog?.result).toBeUndefined()
  })
  it('keeps a committed result after refresh failure and never resubmits it', async () => {
    const { flow, client, changed, key } = await prepared()
    changed.mockRejectedValueOnce(Error('offline')); await flow.execute(key)
    expect(flow.getSnapshot().dialog?.phase).toBe('success'); expect(flow.getSnapshot().refreshError).toBeTruthy()
    await expect(flow.execute(key)).rejects.toThrow()
    expect(client.execute).toHaveBeenCalledTimes(1)
    await flow.changedExternally()
    expect(flow.getSnapshot().refreshError).toBeUndefined()
    expect(client.execute).toHaveBeenCalledTimes(1)
  })
  it('blocks a failed effect and requires a new preview rather than blindly resubmitting', async () => {
    const { flow, client, key } = await prepared()
    client.execute.mockRejectedValueOnce(failed(409)); await expect(flow.execute(key)).rejects.toThrow()
    await expect(flow.execute(key)).rejects.toThrow()
    expect(client.execute).toHaveBeenCalledTimes(1); expect(flow.getSnapshot().dialog?.target).toBeUndefined()
  })
  it('uses the exact invitation receipt even when another pending invitation exists for the same user', async () => {
    const { flow, client, data } = setup(), row = data.rows[2]!
    row.signInSet = false
    const invite = { id: 'original', userId: pavelId, firstName: 'Павел', lastName: 'Примеров', login: 'pprimerov', createdAt: '2026-11-12T10:00:00Z', expiresAt: '2026-11-19T10:00:00Z', createdBy: ownerId, linkDelivery: 'manual' as const }
    data.invites = [invite, { ...invite, id: 'other' }]
    await flow.open(); await flow.prepare({ action: 'revoke', userId: pavelId, inviteId: 'original' })
    await flow.execute(flow.getSnapshot().dialog!.key)
    expect(client.execute).toHaveBeenCalledExactlyOnceWith({ action: 'revoke', userId: pavelId, inviteId: 'original' }, undefined)
  })
  it('refuses a pending invite that disappeared after preparation', async () => {
    const { flow, client, data } = setup(); data.rows[2]!.signInSet = false
    data.invites = [{ id: 'old', userId: pavelId, firstName: 'Павел', lastName: 'Примеров', login: 'pprimerov', createdAt: '2026-11-12T10:00:00Z', expiresAt: '2026-11-19T10:00:00Z', createdBy: ownerId, linkDelivery: 'manual' }]
    await flow.open(); await flow.prepare({ action: 'revoke', userId: pavelId, inviteId: 'old' })
    const key = flow.getSnapshot().dialog!.key; data.invites = []
    await expect(flow.execute(key)).rejects.toThrow('Приглашение уже недоступно'); expect(client.execute).not.toHaveBeenCalled()
  })
  it('rechecks owner-only administrator creation through the reused invitation form', async () => {
    const { flow, client, data, key } = await prepared('invite')
    data.viewer = { ...data.viewer, role: 'member', isAdmin: true }
    await expect(flow.execute(key, { firstName: 'Тест', lastName: 'Сотрудник', login: 'synthetic', jobTitle: '', isAdmin: true, managerId: annaId, positionId: null, officeId: null, unitId: null, divisionScope: 'unspecified', divisionIds: [] })).rejects.toThrow('собственник')
    expect(client.execute).not.toHaveBeenCalled(); expect(flow.getSnapshot().data).toBeUndefined()
  })
  it('preserves the separate ownership modal across a workspace refresh after own live demotion', async () => {
    const { flow, data } = setup(); await flow.open(); await flow.prepare({ action: 'ownership', userId: pavelId })
    data.viewer = { ...data.viewer, role: 'member', isAdmin: true }; await flow.load()
    expect(flow.getSnapshot().dialog?.command.action).toBe('ownership')
    expect(flow.getSnapshot().data?.viewer.role).toBe('member')
  })
})
