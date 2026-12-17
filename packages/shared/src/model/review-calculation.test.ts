import { describe, expect, it } from 'vitest'
import { outsideReview, reviewCalculation, type ReviewCalculationEvent } from './review-calculation'

const event = (id: string, type: string, hour: number, payload: Record<string, unknown> = {}): ReviewCalculationEvent =>
  ({ id, taskId: 'task', type, at: new Date(Date.UTC(2026, 9, 19, hour)), payload })

describe('immutable review calculation history', () => {
  it('binds decisions to IDs, excludes self-completion from waiting and deduplicates replayed decisions', () => {
    const submitted = event('s1', 'task_submitted', 10, { reviewRequired: true })
    const returned = event('r1', 'task_returned', 11, { submissionEventId: 's1' })
    const self = event('s2', 'task_submitted', 12, { reviewRequired: false })
    const complete = event('c1', 'task_completed', 12, { submissionEventId: 's2' })
    const review = reviewCalculation([complete, returned, submitted, self, returned, { ...returned, id: 'r2' }])
    expect(review.intervals).toEqual([{ from: Number(submitted.at), to: Number(returned.at) }])
    expect(review.returns).toEqual([returned])
    expect(review.completionAt(complete)).toBe(Number(self.at))
  })

  it('leaves an unanswered submission paused and ignores decisions for other tasks, unknown IDs and stale timestamps', () => {
    const submitted = event('s1', 'task_submitted', 10, { reviewRequired: true })
    const review = reviewCalculation([
      submitted, event('x', 'task_returned', 9, { submissionEventId: 's1' }),
      event('y', 'task_completed', 12, { submissionEventId: 'unknown' }),
      { ...event('z', 'task_returned', 11, { submissionEventId: 's1' }), taskId: 'other' },
    ])
    expect(review.intervals).toEqual([{ from: Number(submitted.at), to: null }])
    expect(review.returns).toEqual([])
    expect(review.completionAt(review.events.find(e => e.id === 'y')!)).toBeNull()
  })

  it('closes waiting on cancellation but never treats cancellation or an already-returned submission as accepted', () => {
    const submitted = event('s', 'task_submitted', 10, { reviewRequired: true })
    const cancelled = event('x', 'task_cancelled', 12, { submissionEventId: 's' })
    const completion = event('c', 'task_completed', 13, { submissionEventId: 's' })
    const review = reviewCalculation([submitted, cancelled, completion])
    expect(review.intervals[0]!.to).toBe(Number(cancelled.at))
    expect(review.completionAt(completion)).toBeNull()
    expect(review.lifecycleEvents).toEqual([submitted, cancelled])
  })

  it('keeps actual legacy lifecycle changes while rejecting repeated ID-bound decisions after acceptance', () => {
    const submitted = event('s', 'task_submitted', 10, { reviewRequired: true })
    const accepted = event('c', 'task_completed', 11, { submissionEventId: 's' })
    const reopened = event('r', 'task_reopened', 13)
    const legacy = event('legacy', 'task_completed', 14)
    const cancelled = event('cancel', 'task_cancelled', 15)
    const review = reviewCalculation([submitted, accepted,
      ...['task_completed', 'task_returned', 'task_cancelled'].map((type, i) => event(`replay${i}`, type, 12, { submissionEventId: 's' })),
      reopened, legacy, cancelled])
    expect(review.lifecycleEvents).toEqual([submitted, accepted, reopened, legacy, cancelled])
  })

  it('clips and unions intervals while preserving the nominal endpoints', () => {
    expect(outsideReview(0, 20, [{ from: 3, to: 7 }, { from: 5, to: 10 }, { from: 15, to: null }])).toEqual([
      { from: 0, to: 3 }, { from: 10, to: 15 },
    ])
    expect(outsideReview(5, 10, [{ from: 0, to: null }])).toEqual([])
    expect(outsideReview(10, 5, [])).toEqual([])
  })
})
