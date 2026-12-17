import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../api/http'
import { mayOfferOwnership, OwnershipFlow, type OwnershipClient } from './ownershipFlow'
import { annaId, company, irinaId, ownershipPreview, ownerId } from './ownershipTestSupport'

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const flush = async () => { await Promise.resolve(); await Promise.resolve() }
function setup() {
  const users = company(), refresh = vi.fn(async () => {})
  const client = { context: vi.fn(async () => ({ viewer: users[0]!, users, signInSet: true })),
    preview: vi.fn(async (id: string) => ownershipPreview(id)), confirm: vi.fn<OwnershipClient['confirm']>(async () => {}) }
  const flow = new OwnershipFlow(client, annaId, refresh)
  return { flow, client, users, refresh }
}
const apiError = (error: ConstructorParameters<typeof ApiRequestError>[1]['error'], status = 409, message?: string) => new ApiRequestError(status, { error, message })

describe('ownership modal controller', () => {
  it('offers ownership only from an active owner to another active non-owner', () => {
    const users = company()
    expect(mayOfferOwnership(users[0]!, users[1]!)).toBe(true)
    expect(mayOfferOwnership({ ...users[0]!, role: 'member', isAdmin: true }, users[1]!)).toBe(false)
    expect(mayOfferOwnership(users[0]!, users[0]!)).toBe(false)
    expect(mayOfferOwnership(users[0]!, { ...users[1]!, disabled: true })).toBe(false)
  })
  it('binds confirmation to the displayed preview and sends only one second factor', async () => {
    const { flow, client, refresh } = setup(); await flow.open(); flow.continue()
    await flow.confirm({ recoveryCode: 'DEMO-0001' })
    expect(client.confirm).toHaveBeenCalledExactlyOnceWith({ targetUserId: annaId, previewToken: 'synthetic-preview', recoveryCode: 'DEMO-0001' })
    expect(refresh).toHaveBeenCalledTimes(1); expect(flow.getSnapshot()).toMatchObject({ phase: 'success', committed: true, busy: false })
  })
  it('suppresses an old recipient preview after another recipient has been requested', async () => {
    const { flow, client } = setup(), first = deferred<ReturnType<typeof ownershipPreview>>()
    client.preview.mockImplementationOnce(() => first.promise)
    const old = flow.open(); await flush(); await flow.load(irinaId)
    first.resolve(ownershipPreview(annaId)); await old
    expect(flow.getSnapshot().preview?.newOwner.id).toBe(irinaId)
  })
  it('suppresses a late preview after close', async () => {
    const { flow, client } = setup(), waiting = deferred<ReturnType<typeof ownershipPreview>>()
    client.preview.mockImplementationOnce(() => waiting.promise)
    const load = flow.open(); await flush(); flow.close()
    const closed = flow.getSnapshot(); waiting.resolve(ownershipPreview()); await load
    expect(flow.getSnapshot()).toBe(closed)
  })
  it('denies a stale owner before requesting a preview', async () => {
    const { flow, client, users } = setup(); client.context.mockResolvedValue({ viewer: { ...users[0]!, role: 'member' }, users, signInSet: true })
    await flow.open(); expect(client.preview).not.toHaveBeenCalled(); expect(flow.getSnapshot().issue?.kind).toBe('forbidden')
  })
  it('blocks a disabled recipient and does not send a preview', async () => {
    const { flow, client, users } = setup(); users[1]!.disabled = true
    await flow.open(); expect(client.preview).not.toHaveBeenCalled(); expect(flow.getSnapshot().preview).toBeUndefined()
  })
  it('fails closed when an older server omits the authoritative full tree', async () => {
    const { flow, client } = setup(), preview = ownershipPreview(); delete preview.treeSnapshot
    client.preview.mockResolvedValue(preview)
    await flow.open(); flow.continue(); await flow.confirm({ code: '123456' })
    expect(flow.getSnapshot()).toMatchObject({ phase: 'blocked', busy: false })
    expect(flow.getSnapshot().preview).toBeUndefined()
    expect(client.confirm).not.toHaveBeenCalled()
  })
  it('blocks missing 2FA without submitting', async () => {
    const { flow, client, users } = setup(); client.context.mockResolvedValue({ viewer: users[0]!, users, signInSet: false })
    await flow.open(); flow.continue(); await flow.confirm({ code: '123456' })
    expect(flow.getSnapshot().issue?.kind).toBe('no2fa'); expect(client.confirm).not.toHaveBeenCalled()
  })
  it('keeps an invalid code retry bound to the same preview', async () => {
    const { flow, client } = setup(); await flow.open(); flow.continue()
    client.confirm.mockRejectedValueOnce(apiError('invalid_code', 400)); await flow.confirm({ code: '000000' })
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirm', issue: { kind: 'code' } })
    await flow.confirm({ code: '123456' }); expect(client.confirm.mock.calls[1]![0].previewToken).toBe('synthetic-preview')
  })
  it.each(['stale_preview', 'unit_head_conflict', 'unavailable', 'forbidden', 'conflict'] as const)('discards the old preview on %s', async error => {
    const { flow, client } = setup(); await flow.open(); flow.continue()
    client.confirm.mockRejectedValueOnce(apiError(error)); await flow.confirm({ code: '123456' })
    expect(flow.getSnapshot()).toMatchObject({ phase: 'blocked', committed: false }); expect(flow.getSnapshot().preview).toBeUndefined()
    await flow.confirm({ code: '123456' }); expect(client.confirm).toHaveBeenCalledTimes(1)
  })
  it('blocks a preview with structural conflicts', async () => {
    const { flow, client } = setup(); client.preview.mockResolvedValue({ ...ownershipPreview(), canConfirm: false })
    await flow.open(); flow.continue(); await flow.confirm({ code: '123456' }); expect(client.confirm).not.toHaveBeenCalled()
  })
  it('prevents double submission and recipient changes while the mutation is pending', async () => {
    const { flow, client } = setup(), waiting = deferred<void>(); client.confirm.mockReturnValue(waiting.promise)
    await flow.open(); flow.continue(); const sent = flow.confirm({ code: '123456' })
    await flow.confirm({ code: '123456' }); await flow.load(irinaId); flow.select(); flow.back()
    expect(client.confirm).toHaveBeenCalledTimes(1); expect(client.preview).toHaveBeenCalledTimes(1)
    waiting.resolve(); await sent
  })
  it('accepts its HTTP204 after its own owner demotion already arrived through live data', async () => {
    const { flow, client, refresh, users } = setup(), waiting = deferred<void>(); client.confirm.mockReturnValue(waiting.promise)
    await flow.open(); flow.continue(); const sent = flow.confirm({ code: '123456' })
    flow.observeViewer({ ...users[0]!, role: 'member', managerId: annaId })
    expect(flow.getSnapshot().phase).toBe('confirm'); waiting.resolve(); await sent
    expect(flow.getSnapshot()).toMatchObject({ phase: 'success', committed: true }); expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('refreshes the workspace after a late successful mutation even when its modal was closed', async () => {
    const { flow, client, refresh } = setup(), waiting = deferred<void>(); client.confirm.mockReturnValue(waiting.promise)
    await flow.open(); flow.continue(); const sent = flow.confirm({ code: '123456' }); flow.close()
    const closed = flow.getSnapshot(); waiting.resolve(); await sent
    expect(refresh).toHaveBeenCalledTimes(1); expect(flow.getSnapshot()).toBe(closed)
  })
  it('clears old payload on an identity switch, but still refreshes a later committed mutation', async () => {
    const { flow, client, refresh, users } = setup(), waiting = deferred<void>(); client.confirm.mockReturnValue(waiting.promise)
    await flow.open(); flow.continue(); const sent = flow.confirm({ code: '123456' })
    flow.observeViewer(users[2]!); expect(flow.getSnapshot().preview).toBeUndefined()
    waiting.resolve(); await sent; expect(refresh).toHaveBeenCalledTimes(1); expect(flow.getSnapshot().preview).toBeUndefined()
  })
  it('never resubmits a successful transfer when the following refresh fails', async () => {
    const { flow, client, refresh } = setup(); refresh.mockRejectedValueOnce(new Error('Refresh offline'))
    await flow.open(); flow.continue(); await flow.confirm({ code: '123456' })
    expect(flow.getSnapshot()).toMatchObject({ phase: 'success', committed: true, issue: { kind: 'refresh' } })
    await flow.confirm({ code: '123456' }); await flow.load(ownerId); await flow.refreshCommitted()
    expect(client.confirm).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(2)
  })
})
