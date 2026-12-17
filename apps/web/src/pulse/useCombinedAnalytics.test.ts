import { describe, expect, it, vi } from 'vitest'
import type { PeriodSelection, PulseRangeDto, RatingRangeDto } from '@task-manager/shared/model'
import { createCombinedAnalyticsLoader } from './useCombinedAnalytics'

vi.mock('../api/server', () => ({ ratingApi: { forPeriod: vi.fn() } }))
vi.mock('./api', () => ({ pulseApi: { tableForPeriod: vi.fn() } }))
vi.mock('../personalData', () => ({ contentGeneration: () => 0, onContentChange: vi.fn(), useContentGeneration: vi.fn() }))
vi.mock('../pwa/session', () => ({ sessionRevision: () => 'A', onSessionEnded: vi.fn() }))
const selection: PeriodSelection = { kind: 'range', from: '2026-01-01', to: '2026-01-31' }
const rating: RatingRangeDto = { period: 'range', from: selection.from, to: selection.to, rows: [], noTasks: ['visible-person'] }
const pulse: PulseRangeDto = { period: 'range', from: selection.from, to: selection.to, people: [] }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('combined analytics request boundaries', () => {
  it('aborts the old period and never lets delayed old data replace the new period', async () => {
    const oldRating = deferred<RatingRangeDto>(), oldPulse = deferred<PulseRangeDto>()
    const read = { rating: vi.fn().mockImplementationOnce(() => oldRating.promise).mockResolvedValue(rating), pulse: vi.fn().mockImplementationOnce(() => oldPulse.promise).mockResolvedValue(pulse) }
    const loader = createCombinedAnalyticsLoader(read, () => 'sessionA:content1')
    const first = loader.load({ kind: 'all' }, ['one'], {})
    await Promise.resolve()
    const signal = read.rating.mock.calls[0]![1] as AbortSignal
    const key = {}
    await loader.load(selection, ['one'], key)
    expect(signal.aborted).toBe(true)
    oldRating.resolve({ ...rating, period: 'all', noTasks: ['stale-private-person'] })
    oldPulse.resolve({ ...pulse, period: 'all' })
    await first
    expect(loader.getSnapshot().key).toBe(key)
    expect(loader.getSnapshot().rating.data).toBe(rating)
    expect(loader.getSnapshot().pulse.data).toBe(pulse)
  })

  it.each(['sessionB:content1', 'sessionA:content2'])('discards replies after changed authentication/content (%s)', async next => {
    const answer = deferred<RatingRangeDto>(), figures = deferred<PulseRangeDto>()
    let revision = 'sessionA:content1'
    const loader = createCombinedAnalyticsLoader({ rating: vi.fn(() => answer.promise), pulse: vi.fn(() => figures.promise) }, () => revision)
    const pending = loader.load(selection, [], {})
    revision = next
    loader.clear()
    expect(loader.getSnapshot().rating.data).toBeNull()
    expect(loader.getSnapshot().pulse.data).toBeNull()
    answer.resolve(rating); figures.resolve(pulse)
    await pending
    expect(loader.getSnapshot().key).toBeNull()
    expect(loader.getSnapshot().rating.data).toBeNull()
    expect(loader.getSnapshot().pulse.data).toBeNull()
  })

  it('keeps an allowed rating usable while Pulse fails, preserving the real failure', async () => {
    const denied = new Error('denied')
    const loader = createCombinedAnalyticsLoader({ rating: vi.fn(async () => rating), pulse: vi.fn(async () => { throw denied }) }, () => 'A')
    await loader.load(selection, [], {})
    expect(loader.getSnapshot().rating.data).toBe(rating)
    expect(loader.getSnapshot().pulse).toEqual({ data: null, loading: false, error: denied })
    loader.clear()
    expect(loader.getSnapshot().rating.data).toBeNull()
    expect(loader.getSnapshot().pulse.error).toBeNull()
  })
})
