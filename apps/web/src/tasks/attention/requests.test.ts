import { describe, expect, it } from 'vitest'
import { AttentionRequests } from './requests'

describe('snapshot request lifetime', () => {
  it.each(['page', 'ack'] as const)('scope reset releases %s and stale finally cannot unlock its successor', kind => {
    const requests = new AttentionRequests()
    const old = requests.begin(kind)!
    expect(requests.begin(kind)).toBeNull()
    requests.reset()
    const fresh = requests.begin(kind)!
    expect(fresh).not.toBeNull()
    expect(requests.finish(old)).toBe(false)
    expect(requests.owns(fresh)).toBe(true)
    expect(requests.begin(kind)).toBeNull()
    expect(requests.finish(fresh)).toBe(true)
    expect(requests.begin(kind)).not.toBeNull()
  })
  it('retries the failed refresh of new events, not the old continuation cursor', () => {
    const requests = new AttentionRequests()
    const older = requests.begin('page', 'old-cursor')!; requests.pageSucceeded(older); requests.finish(older)
    const refresh = requests.begin('page')!; requests.failPage(refresh); requests.finish(refresh)
    expect(requests.retryBefore()).toBeUndefined()
    const retry = requests.begin('page', requests.retryBefore())!
    expect(retry.before).toBe(refresh.before)
  })
  it('retains an exact failed older-page cursor but drops its error owner after reset', () => {
    const requests = new AttentionRequests()
    const page = requests.begin('page', 'before-this-event')!; requests.failPage(page); requests.finish(page)
    expect(requests.retryBefore()).toBe('before-this-event')
    requests.reset(); requests.failPage(page)
    expect(requests.retryBefore()).toBeUndefined()
  })
})
