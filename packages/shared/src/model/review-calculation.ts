/** Minimal immutable history used by rating and Pulse, independently of the card's history limit. */
export interface ReviewCalculationEvent {
  id?: string
  taskId: string
  type: string
  payload: Record<string, unknown>
  at: string | Date
}

export interface ReviewInterval {
  from: number
  /** null while the submission is still awaiting a decision. */
  to: number | null
}

export const reviewEventTime = (event: ReviewCalculationEvent): number =>
  event.at instanceof Date ? event.at.getTime() : Date.parse(event.at)

/** Keep event identity, with a deterministic fallback for older callers that did not load IDs. */
export function uniqueCalculationEvents<E extends ReviewCalculationEvent>(events: readonly E[]): E[] {
  const seen = new Set<string>()
  return events.filter((event) => {
    const key = event.id ?? JSON.stringify([event.taskId, event.type, reviewEventTime(event), event.payload])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).sort((a, b) => reviewEventTime(a) - reviewEventTime(b) || Number(b.type === 'task_submitted') - Number(a.type === 'task_submitted'))
}

/** One task's ID-bound review intervals and decisions. Replayed decisions never add a second interval/return. */
export function reviewCalculation<E extends ReviewCalculationEvent>(history: readonly E[]) {
  const events = uniqueCalculationEvents(history)
  const submissions = new Map(events.filter((event) => event.type === 'task_submitted' && event.id).map((event) => [event.id!, event]))
  const decisions = new Map<string, E>()
  for (const event of events) {
    const id = event.payload.submissionEventId
    if (typeof id !== 'string' || !['task_returned', 'task_completed', 'task_cancelled'].includes(event.type)) continue
    const submission = submissions.get(id)
    if (!submission || submission.taskId !== event.taskId || reviewEventTime(event) < reviewEventTime(submission) || decisions.has(id)) continue
    decisions.set(id, event)
  }
  const intervals: ReviewInterval[] = []
  const closedIntervals: ReviewInterval[] = []
  for (const [id, submission] of submissions) {
    if (submission.payload.reviewRequired !== true) continue
    intervals.push({ from: reviewEventTime(submission), to: decisions.has(id) ? reviewEventTime(decisions.get(id)!) : null })
  }
  // Only an ID-bound new completion proves a closed interval. Legacy done/reopen gaps keep their old rules.
  for (const decision of decisions.values()) {
    if (decision.type !== 'task_completed') continue
    const reopened = events.find((event) => event.type === 'task_reopened' && reviewEventTime(event) >= reviewEventTime(decision))
    closedIntervals.push({ from: reviewEventTime(decision), to: reopened ? reviewEventTime(reopened) : null })
  }
  return {
    events,
    /** Actual lifecycle changes; rejected/replayed ID-bound decisions cannot replace a standing completion. */
    lifecycleEvents: events.filter((event) => {
      if (event.type === 'task_submitted' || event.type === 'task_reopened') return true
      if (!['task_returned', 'task_completed', 'task_cancelled'].includes(event.type)) return false
      const id = event.payload.submissionEventId
      return typeof id !== 'string' || decisions.get(id) === event
    }),
    intervals,
    closedIntervals,
    returns: [...decisions.values()].filter((event) => event.type === 'task_returned'),
    /** Legacy completions retain their event date. A new completion must be the actual decision for its submission. */
    completionAt(event: E): number | null {
      const id = event.payload.submissionEventId
      if (typeof id !== 'string') return reviewEventTime(event)
      const submission = submissions.get(id)
      return submission && decisions.get(id) === event && event.type === 'task_completed' ? reviewEventTime(submission) : null
    },
  }
}

/** Active pieces of [from,to), without moving either endpoint or the nominal deadline. */
export function outsideReview(from: number, to: number, intervals: readonly ReviewInterval[]): { from: number; to: number }[] {
  if (to <= from) return []
  let cursor = from
  const result: { from: number; to: number }[] = []
  for (const interval of [...intervals].sort((a, b) => a.from - b.from)) {
    const end = interval.to ?? Infinity
    if (end <= cursor || interval.from >= to) continue
    if (interval.from > cursor) result.push({ from: cursor, to: Math.min(interval.from, to) })
    cursor = Math.max(cursor, end)
    if (cursor >= to) break
  }
  if (cursor < to) result.push({ from: cursor, to })
  return result
}
