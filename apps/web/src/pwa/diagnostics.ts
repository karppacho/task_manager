import { DEMO } from '../api'
import { request } from '../api/http'

/** At most this many notes per page load: a loop cannot flood the server log. */
const LIMIT = 20
let sent = 0

/**
 * A note for the server log about how a link from a push went (POST /api/diagnostics): where it came from, whether its task
 * was in the data, whether it opened. A phone has no inspector without a Mac, so this is how a failure gets seen.
 * Ids and flags only; it never stands in the way.
 */
export function reportLink(event: string, details: Record<string, string | number | boolean | null>): void {
  if (DEMO || sent >= LIMIT) return
  sent += 1
  request('POST', '/diagnostics', { source: 'page', event, details }).catch(() => {})
}
