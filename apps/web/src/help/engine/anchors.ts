// Waiting for a step's anchor. The DOM lookup is injected (`AnchorEnv`), so the waiting itself is testable without a DOM.

/** How long a step waits for its anchor to appear before it goes on without a frame. */
export const ANCHOR_WAIT_MS = 2000
const POLL_MS = 50

export interface AnchorEnv<T> {
  /** The visible element of the current layout for one of the names, or null. */
  find(names: readonly string[]): T | null
  /** Resolves after `ms`, or at once when the signal aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  now(): number
}

export type AnchorResult<T> = { kind: 'found'; el: T } | { kind: 'missing' } | { kind: 'aborted' }

/**
 * Looks for the anchor now and then until `timeoutMs`. No names: nothing to wait for. A cancelled wait returns
 * `aborted` and the caller must not draw anything.
 */
export async function resolveAnchor<T>(
  names: readonly string[],
  env: AnchorEnv<T>,
  signal: AbortSignal,
  timeoutMs: number = ANCHOR_WAIT_MS,
): Promise<AnchorResult<T>> {
  if (signal.aborted) return { kind: 'aborted' }
  if (names.length === 0) return { kind: 'missing' }
  const startedAt = env.now()
  for (;;) {
    const el = env.find(names)
    if (el) return { kind: 'found', el }
    if (env.now() - startedAt >= timeoutMs) return { kind: 'missing' }
    await env.sleep(POLL_MS, signal)
    if (signal.aborted) return { kind: 'aborted' }
  }
}

/**
 * Waits until `ready()` holds, up to `timeoutMs`: a found anchor a tap cannot reach yet (the phone menu sliding in, a window
 * opening). False on the timeout and on a cancel.
 */
export async function waitFor(
  ready: () => boolean,
  env: Pick<AnchorEnv<unknown>, 'sleep' | 'now'>,
  signal: AbortSignal,
  timeoutMs: number = ANCHOR_WAIT_MS,
): Promise<boolean> {
  const startedAt = env.now()
  for (;;) {
    if (signal.aborted) return false
    if (ready()) return true
    if (env.now() - startedAt >= timeoutMs) return false
    await env.sleep(POLL_MS, signal)
  }
}
