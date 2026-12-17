import type { AttentionSource } from './source'
import { NO_ATTENTION, type AttentionMap } from './model'
import { ForegroundRefresh } from '../../pwa/foregroundRefresh'
import type { TaskAttentionSummary } from '@task-manager/shared/model'

export interface AttentionState { scope: string; tasks: AttentionMap; version: number; error: unknown; loading: boolean }

/** At most one read and one pending invalidation, fenced by content/session scope. */
export class AttentionStore {
  private listeners = new Set<() => void>()
  private state: AttentionState
  private reads: ForegroundRefresh<TaskAttentionSummary>
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(private source: AttentionSource, private scope: () => string, private removed: (id: string) => boolean = () => false) {
    this.state = { scope: scope(), tasks: NO_ATTENTION, version: 0, error: null, loading: false }
    this.reads = new ForegroundRefresh(
      () => this.source.summary(),
      result => this.publish({ tasks: new Map(result.tasks.filter(item => item.unseenCount > 0 && !this.removed(item.taskId)).map(item => [item.taskId, item])), loading: false, error: null }),
      this.scope, undefined, error => this.publish({ error, loading: false }),
    )
  }
  getSnapshot = (): AttentionState => this.state
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish(next: Partial<AttentionState>): void { this.state = { ...this.state, ...next }; this.listeners.forEach(listener => listener()) }
  clear = (): void => { this.reads.reset(); clearTimeout(this.timer); this.publish({ scope: this.scope(), tasks: NO_ATTENTION, error: null, loading: false, version: this.state.version + 1 }) }
  pause = (): void => { clearTimeout(this.timer); this.reads.pause() }
  resume = (): void => { this.reads.resume() }
  refresh = async (): Promise<void> => {
    const scope = this.scope()
    if (scope !== this.state.scope) this.clear()
    if (typeof document === 'undefined' || document.visibilityState === 'visible') this.publish({ scope, loading: true })
    await this.reads.refresh()
  }
  signal = (): void => {
    clearTimeout(this.timer)
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    this.timer = setTimeout(() => { this.publish({ version: this.state.version + 1 }); void this.refresh() }, 300)
  }
}
