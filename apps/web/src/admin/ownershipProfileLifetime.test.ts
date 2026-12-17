import { describe, expect, it, vi } from 'vitest'
import { OwnershipFlow } from './ownershipFlow'
import { ApiRequestError } from '../api/http'
import { ownershipProfileVisible } from './ownershipProfileLifetime'
import { annaId, company, ownershipPreview } from './ownershipTestSupport'

describe('profile ownership operation lifetime', () => {
  it('retains pending and final transfer across card reloads while clearing every hard security boundary', async () => {
    const users = company(), identity = {}, access = {}, refreshedAccess = {}
    const opened = { identity, access, viewer: users[0]! }
    let release!: () => void
    const client = { context: vi.fn(async () => ({ viewer: users[0]!, users, signInSet: true })),
      preview: vi.fn(async () => ownershipPreview()), confirm: vi.fn(() => new Promise<void>(resolve => { release = resolve })) }
    const flow = new OwnershipFlow(client, annaId, async () => {})
    await flow.open(); flow.continue()
    const refreshed = { identity, access: refreshedAccess }
    expect(ownershipProfileVisible(opened, refreshed, flow.getSnapshot())).toBe(false)
    const pending = flow.confirm({ code: '123456' })
    expect(ownershipProfileVisible(opened, refreshed, flow.getSnapshot())).toBe(true)
    release(); await pending
    expect(flow.getSnapshot().phase).toBe('success')
    expect(ownershipProfileVisible(opened, refreshed, flow.getSnapshot())).toBe(true)
    // A logout, viewer/profile switch or content invalidation rotates identity, even after a successful commit.
    expect(ownershipProfileVisible(opened, { ...refreshed, identity: {} }, flow.getSnapshot())).toBe(false)
    expect(ownershipProfileVisible(opened, { ...refreshed, viewer: users[1] }, flow.getSnapshot())).toBe(false)
    expect(ownershipProfileVisible(opened, { ...refreshed, viewer: { ...users[0]!, disabled: true } }, flow.getSnapshot())).toBe(false)
    for (const error of ['unauthorized', 'forbidden', 'not_found'] as const) {
      expect(ownershipProfileVisible(opened, { ...refreshed, error: new ApiRequestError(403, { error }) }, flow.getSnapshot())).toBe(false)
    }
    expect(ownershipProfileVisible(opened, { ...refreshed, error: new Error('Network unavailable') }, flow.getSnapshot())).toBe(true)
    expect(ownershipProfileVisible(opened, { ...refreshed, error: new ApiRequestError(503, { error: 'unavailable' }) }, flow.getSnapshot())).toBe(true)
  })
})
