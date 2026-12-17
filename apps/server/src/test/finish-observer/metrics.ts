import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks'

export function validMetrics(value: unknown, required: string[]): boolean {
  const report = value as ReturnType<ReturnType<typeof processMetrics>['close']>
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
  return Boolean(report && report.overflow === false && Array.isArray(report.windows) && report.windows.length > 0 && required.every((phase) => report.windows.some((w) => w.phase === phase)) && report.windows.every((window) =>
    ['setup', 'warm', 'startup', 'run', 'measure'].includes(window.phase) && finite(window.start) && finite(window.end) && window.end >= window.start &&
    [window.utilization?.idle, window.utilization?.active, window.utilization?.utilization, window.delayMs?.p50, window.delayMs?.p95, window.delayMs?.max].every(finite) &&
    Array.isArray(window.gc) && window.gc.every((entry) => [entry.start, entry.durationMs, entry.kind].every(finite))))
}

export function processMetrics() {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  const windows: { phase: string; start: number; end: number; utilization: ReturnType<typeof performance.eventLoopUtilization>; delayMs: { p50: number; p95: number; max: number } }[] = []
  const gc: { start: number; durationMs: number; kind: number }[] = []
  let phase = 'setup'
  let from = performance.eventLoopUtilization()
  let started = performance.now()
  let overflow = false
  const collect = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      if (gc.length >= 10000) { overflow = true; continue }
      gc.push({ start: entry.startTime, durationMs: entry.duration, kind: (entry as unknown as { detail: { kind: number } }).detail.kind })
    }
  }
  const observer = new PerformanceObserver((list) => collect(list.getEntries()))
  observer.observe({ entryTypes: ['gc'] }); delay.enable()
  let closed = false
  const mark = (next: string) => {
    if (phase === next) return
    const end = performance.now()
    windows.push({ phase, start: started, end, utilization: performance.eventLoopUtilization(from), delayMs: { p50: delay.percentile(50) / 1e6, p95: delay.percentile(95) / 1e6, max: delay.max / 1e6 } })
    phase = next; started = end; from = performance.eventLoopUtilization(); delay.reset()
  }
  return { mark, close() {
    if (closed) throw new Error('Process metrics closed twice')
    closed = true; mark('closed'); collect(observer.takeRecords()); observer.disconnect(); delay.disable()
    return { windows: windows.map((window) => ({ ...window, gc: gc.filter((entry) => entry.start >= window.start && entry.start < window.end) })), overflow,
      meaning: 'process-local phase windows; GC/event-loop correlation only, not PostgreSQL CPU or an exclusive decomposition' }
  } }
}
