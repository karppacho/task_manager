import type { LookupAddress } from 'node:dns'
import { describe, expect, it, vi } from 'vitest'
import { createPushLookup, isStubAddress, resolveOverHttps } from './lookup'

const APPLE = 'web.push.apple.com'

/** A system resolver that always gives `addresses` (or `error`) and counts its calls. */
function system(addresses: string[], error?: NodeJS.ErrnoException) {
  return vi.fn((_host: string, _options: unknown, callback: (e: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) =>
    callback(error ?? null, addresses.map((address) => ({ address, family: 4 }))),
  )
}

/** Runs one lookup and returns what the connection would get. */
function run(lookup: ReturnType<typeof createPushLookup>, all: boolean) {
  return new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number }>((resolve) =>
    lookup(APPLE, { all }, (error, address, family) => resolve({ error, address, family })),
  )
}

describe('isStubAddress', () => {
  it('knows the stub ranges of fake-IP VPNs and nothing else', () => {
    for (const stub of ['127.101.1.194', '127.0.0.1', '0.0.0.0', '198.18.0.5', '198.19.255.1', '::1']) expect(isStubAddress(stub), stub).toBe(true)
    for (const real of ['17.188.181.206', '142.250.74.10', '192.168.1.10', '198.20.0.1', '2a00:1450::1']) expect(isStubAddress(real), real).toBe(false)
  })
})

describe('createPushLookup', () => {
  it('keeps a real system answer and does not ask over https', async () => {
    const overHttps = vi.fn()
    const lookup = createPushLookup(system(['17.188.181.206']), overHttps)
    expect(await run(lookup, false)).toEqual({ error: null, address: '17.188.181.206', family: 4 })
    expect(await run(lookup, true)).toEqual({ error: null, address: [{ address: '17.188.181.206', family: 4 }], family: undefined })
    expect(overHttps).not.toHaveBeenCalled()
  })

  it('replaces a VPN stub with the real address and remembers it for its TTL (at least a minute)', async () => {
    let clock = 0
    const sys = system(['127.101.1.194'])
    const overHttps = vi.fn(async () => ({ addresses: ['17.188.181.206', '17.188.181.140'], ttlMs: 30_000 }))
    const lookup = createPushLookup(sys, overHttps, () => clock)

    expect(await run(lookup, false)).toMatchObject({ error: null, address: '17.188.181.206', family: 4 })
    expect((await run(lookup, true)).address).toEqual([
      { address: '17.188.181.206', family: 4 },
      { address: '17.188.181.140', family: 4 },
    ])
    expect(sys).toHaveBeenCalledTimes(1)
    expect(overHttps).toHaveBeenCalledTimes(1)

    clock = 61_000
    await run(lookup, false)
    expect(overHttps).toHaveBeenCalledTimes(2)
  })

  it('falls back to the stub when DNS over HTTPS fails, and passes system errors on', async () => {
    const lookup = createPushLookup(system(['127.101.1.194']), async () => Promise.reject(new Error('offline')))
    expect(await run(lookup, false)).toMatchObject({ error: null, address: '127.101.1.194' })

    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    expect((await run(createPushLookup(system([], notFound), vi.fn()), false)).error).toBe(notFound)
  })
})

describe('resolveOverHttps', () => {
  it('takes A records only, tries the next server after a failure, and reports the shortest TTL', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            Answer: [
              { type: 5, data: 'web.push.apple.com.akadns.net.', TTL: 300 },
              { type: 1, data: '17.188.181.206', TTL: 45 },
              { type: 1, data: '17.188.181.140', TTL: 60 },
            ],
          }),
        ),
      )
    expect(await resolveOverHttps(APPLE, fetchImpl as unknown as typeof fetch)).toEqual({
      addresses: ['17.188.181.206', '17.188.181.140'],
      ttlMs: 45_000,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(String(fetchImpl.mock.calls[1]![0])).toBe('https://1.1.1.1/dns-query?name=web.push.apple.com&type=A')
  })
})
