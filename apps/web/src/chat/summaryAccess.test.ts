import type { WsEvent } from '@task-manager/shared/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeSummaryAccess } from './SummaryChatPanel'

const signals = vi.hoisted(() => ({
  live: undefined as ((event: WsEvent) => void) | undefined, content: undefined as (() => void) | undefined,
}))
vi.mock('./ChatPanel', () => ({ ChatPanel: () => null }))
vi.mock('./useLive', () => ({
  subscribeLive(listener: (event: WsEvent) => void) { signals.live = listener; return () => { signals.live = undefined } },
}))
vi.mock('../personalData', () => ({
  onContentChange(listener: () => void) { signals.content = listener; return () => { signals.content = undefined } },
}))

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' })) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('manager summary permissions and delivery', () => {
  it('drops the old history before fetching and coalesces overlapping invalidations and deliveries', () => {
    const change = vi.fn()
    const stop = observeSummaryAccess('own', change)
    signals.live!({ type: 'task.changed', taskId: 'task' })
    signals.live!({ type: 'chat.changed', chatId: 'other-chat' })
    expect(change).not.toHaveBeenCalled()
    signals.live!({ type: 'chat.changed', chatId: 'own' })
    signals.live!({ type: 'tasks.resync' })
    signals.live!({ type: 'directory.changed' })
    signals.content!() // Actual removals, permanent changes and reconnects invalidate personalData.
    expect(change.mock.calls).toEqual([[null]])
    vi.runAllTimers()
    const firstRevision = change.mock.calls[1]![0]
    expect(typeof firstRevision).toBe('number')
    expect(change).toHaveBeenCalledTimes(2)
    signals.content!()
    vi.runAllTimers()
    expect(change.mock.calls[3]![0]).toBeGreaterThan(firstRevision)
    stop()
  })

  it('masks an inactive tab immediately, rereads on return and cancels a pending read on leaving', () => {
    const change = vi.fn()
    const stop = observeSummaryAccess('own', change)
    Object.assign(document, { visibilityState: 'hidden' })
    signals.content!()
    vi.runAllTimers()
    expect(change.mock.calls).toEqual([[null]])
    Object.assign(document, { visibilityState: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    vi.runAllTimers()
    expect(change).toHaveBeenCalledTimes(2)
    signals.content!()
    stop()
    vi.runAllTimers()
    expect(change).toHaveBeenCalledTimes(3)
    expect(signals.content).toBeUndefined()
    expect(signals.live).toBeUndefined()
  })
})
