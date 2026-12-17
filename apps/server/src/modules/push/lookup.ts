import dns, { type LookupAddress, type LookupAllOptions } from 'node:dns'
import { Agent } from 'node:https'
import { isIPv4, type LookupFunction } from 'node:net'

type SystemLookup = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

/** Answers from DNS over HTTPS live this long at least, so a burst of pushes asks once. */
const MIN_CACHE_MS = 60_000
const DOH_TIMEOUT_MS = 3_000
// Google and Cloudflare by address: no name to resolve, and a VPN cannot rewrite what goes inside https.
const DOH_URLS = ['https://8.8.8.8/resolve', 'https://1.1.1.1/dns-query']

/**
 * A VPN with "fake IP" DNS (Happ, Clash, sing-box) answers every name with a stub address of its own and
 * carries the connection itself; when its tunnel cannot reach the push service, every push times out
 * (seen: web.push.apple.com → 127.101.x.x, connect ETIMEDOUT). No push service lives on such an address.
 */
export function isStubAddress(address: string): boolean {
  if (!isIPv4(address)) return address === '::1'
  const [a, b] = address.split('.').map(Number) as [number, number]
  return a === 127 || a === 0 || (a === 198 && (b === 18 || b === 19))
}

export async function resolveOverHttps(hostname: string, fetchImpl: typeof fetch = fetch): Promise<{ addresses: string[]; ttlMs: number }> {
  let lastError: unknown = new Error('no DNS over HTTPS server answered')
  for (const base of DOH_URLS) {
    try {
      const response = await fetchImpl(`${base}?name=${encodeURIComponent(hostname)}&type=A`, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
      })
      const body = (await response.json()) as { Answer?: { type: number; data: string; TTL: number }[] }
      const answers = (body.Answer ?? []).filter((answer) => answer.type === 1 && isIPv4(answer.data) && !isStubAddress(answer.data))
      if (answers.length > 0) {
        return { addresses: answers.map((answer) => answer.data), ttlMs: Math.min(...answers.map((answer) => answer.TTL)) * 1000 }
      }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

/**
 * The system lookup, except that a stub address for a push service is replaced by the real one from DNS
 * over HTTPS. On a normal host the system answer is used as is.
 */
export function createPushLookup(
  systemLookup: SystemLookup = dns.lookup,
  overHttps: (hostname: string) => Promise<{ addresses: string[]; ttlMs: number }> = resolveOverHttps,
  now: () => number = Date.now,
): LookupFunction {
  const cache = new Map<string, { addresses: string[]; until: number }>()

  return (hostname, options, callback) => {
    const answer = (addresses: LookupAddress[]) => {
      if (options.all) callback(null, addresses)
      else callback(null, addresses[0]!.address, addresses[0]!.family)
    }
    const fromHttps = (addresses: string[]) => addresses.map((address) => ({ address, family: 4 }))

    const cached = cache.get(hostname)
    if (cached && cached.until > now()) return answer(fromHttps(cached.addresses))

    systemLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, [])
      if (addresses.length === 0 || !addresses.every((entry) => isStubAddress(entry.address))) return answer(addresses)
      overHttps(hostname).then(
        (real) => {
          cache.set(hostname, { addresses: real.addresses, until: now() + Math.max(real.ttlMs, MIN_CACHE_MS) })
          answer(fromHttps(real.addresses))
        },
        // No way around the stub: let the connection try it and fail the usual way.
        () => answer(addresses),
      )
    })
  }
}

/** web-push takes an https.Agent; this one keeps connections to the push services open and resolves around a VPN's stubs. */
export const pushAgent = new Agent({ keepAlive: true, lookup: createPushLookup() })
