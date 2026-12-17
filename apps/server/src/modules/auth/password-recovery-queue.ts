type Job = (signal: AbortSignal) => Promise<void>

/** A bounded, single-worker queue. Reservations count while a public request is persisting its rate-limit row. */
export class PasswordRecoveryQueue {
  private accepting = true
  private occupied = 0
  private readonly pending: Job[] = []
  private running: Promise<void> | null = null
  private readonly controller = new AbortController()

  constructor(private readonly capacity = 32) {}

  reserve(): { start: (job: Job) => boolean; release: () => void } | null {
    if (!this.accepting || this.occupied >= this.capacity) return null
    this.occupied++
    let reserved = true
    const release = () => {
      if (!reserved) return
      reserved = false
      this.occupied--
    }
    return {
      release,
      start: (job) => {
        if (!reserved) return false
        if (!this.accepting) { release(); return false }
        reserved = false // The worker now owns this occupied slot.
        this.pending.push(job)
        this.pump()
        return true
      },
    }
  }

  private pump(): void {
    if (this.running || !this.pending.length || !this.accepting) return
    // Start on a microtask so running is installed before even a synchronous injected job can finish.
    this.running = Promise.resolve().then(async () => {
      while (this.accepting && this.pending.length) {
        const job = this.pending.shift()!
        try { await job(this.controller.signal) } catch { /* No exception may expose addresses, tokens or SMTP diagnostics. */ }
        finally { this.occupied-- }
      }
    }).finally(() => { this.running = null; this.pump() })
  }

  /** Tests and shutdown can observe completion without polling or detached tasks. */
  async drain(): Promise<void> {
    while (this.running) await this.running
  }

  /** Cancel unstarted jobs; a started job invalidates its proof, then finishes the bounded SMTP call and DB cleanup. */
  async close(): Promise<void> {
    this.accepting = false
    this.controller.abort()
    this.occupied -= this.pending.length
    this.pending.length = 0
    await this.drain()
  }
}
