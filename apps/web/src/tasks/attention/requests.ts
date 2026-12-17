type Kind = 'page' | 'ack'
export interface AttentionRequest { kind: Kind; before?: string; generation: number }

/** Locks belong to one snapshot generation. A stale finally must never unlock its successor's operation. */
export class AttentionRequests {
  private generation = 0
  private active = new Map<Kind, AttentionRequest>()
  private failedPage: { before?: string } | null = null
  reset(): void { this.generation++; this.active.clear(); this.failedPage = null }
  begin(kind: Kind, before?: string): AttentionRequest | null {
    if (this.active.has(kind)) return null
    const request = { kind, before, generation: this.generation }
    this.active.set(kind, request)
    return request
  }
  owns(request: AttentionRequest): boolean { return request.generation === this.generation && this.active.get(request.kind) === request }
  failPage(request: AttentionRequest): void { if (request.kind === 'page' && this.owns(request)) this.failedPage = { before: request.before } }
  pageSucceeded(request: AttentionRequest): void { if (this.owns(request)) this.failedPage = null }
  retryBefore(): string | undefined { return this.failedPage?.before }
  finish(request: AttentionRequest): boolean { if (!this.owns(request)) return false; this.active.delete(request.kind); return true }
}
