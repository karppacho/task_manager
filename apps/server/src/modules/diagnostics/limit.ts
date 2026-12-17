interface Bucket { tokens: number; at: number; seen: number }

/** Bound both traffic and bookkeeping. Full tables refuse newcomers instead of evicting a hot actor to bypass limits. */
export class DiagnosticsLimit {
  private readonly actors = new Map<string, Bucket>()
  private readonly global: Bucket
  private swept: number
  constructor(private readonly now: () => number = Date.now, private readonly maxActors = 1024) {
    const at = now()
    this.global = { tokens: 30, at, seen: at }
    this.swept = at
  }
  get size(): number { return this.actors.size }
  take(actorId: string): boolean {
    const at = this.now()
    if (at - this.swept >= 30_000) {
      for (const [id, bucket] of this.actors) if (at - bucket.seen > 300_000) this.actors.delete(id)
      this.swept = at
    }
    let bucket = this.actors.get(actorId)
    if (!bucket) {
      if (this.actors.size >= this.maxActors) return false
      bucket = { tokens: 3, at, seen: at }
      this.actors.set(actorId, bucket)
    }
    bucket.tokens = Math.min(3, bucket.tokens + Math.max(0, at - bucket.at) / 30_000)
    bucket.at = at; bucket.seen = at
    this.global.tokens = Math.min(30, this.global.tokens + Math.max(0, at - this.global.at) / 1000)
    this.global.at = at
    if (bucket.tokens < 1 || this.global.tokens < 1) return false
    bucket.tokens--; this.global.tokens--
    return true
  }
}
