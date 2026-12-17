/** One read at a time, with one follow-up for any burst of invalidations. */
export class ForegroundRefresh<T> {
  private active: Promise<void> | undefined
  private dirty = false
  private generation = 0
  private enabled = true

  constructor(
    private read: () => Promise<T>,
    private publish: (value: T) => void,
    private scope: () => string,
    private visible: () => boolean = () => typeof document === 'undefined' || document.visibilityState === 'visible',
    private failed: (error: unknown) => void = () => {},
  ) {}

  /** Invalidates late responses, including those of sources without AbortSignal support. */
  reset(): void { this.generation++; this.dirty = false }
  pause(): void { this.enabled = false; this.reset() }
  resume(): void { this.enabled = true }

  refresh = (): Promise<void> => {
    this.dirty = true
    if (this.active) return this.active
    if (!this.enabled || !this.visible()) return Promise.resolve()
    const work = this.drain()
    this.active = work
    void work.finally(() => { if (this.active === work) this.active = undefined })
    return work
  }

  private async drain(): Promise<void> {
    while (this.dirty && this.enabled && this.visible()) {
      this.dirty = false
      const generation = this.generation, scope = this.scope()
      try {
        const value = await this.read()
        if (this.enabled && generation === this.generation && scope === this.scope()) this.publish(value)
      } catch (error) {
        if (this.enabled && generation === this.generation && scope === this.scope()) this.failed(error)
      }
    }
  }
}
