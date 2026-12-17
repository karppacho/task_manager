import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { webTokenKey, webTokenPair } from './web-tokens'

describe('dedicated web credentials', () => {
  it('reconstructs a pair while separating deployment keys, row identities and credential purposes', () => {
    const encryptionKey = randomBytes(32)
    const key = webTokenKey(encryptionKey)
    expect(key.equals(encryptionKey)).toBe(false)
    expect(key.equals(webTokenKey(encryptionKey))).toBe(true)
    const id = randomUUID()
    const pair = webTokenPair(id, key)
    expect(webTokenPair(id, webTokenKey(encryptionKey))).toEqual(pair)
    expect(pair.accessToken).not.toBe(pair.refreshToken)
    for (const token of Object.values(pair)) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(webTokenPair(randomUUID(), key)).not.toEqual(pair)
    expect(webTokenPair(id, webTokenKey(randomBytes(32)))).not.toEqual(pair)
  })

  it('refuses truncated keys instead of silently issuing weak credentials', () => {
    expect(() => webTokenKey(Buffer.alloc(16))).toThrow()
    expect(() => webTokenPair(randomUUID(), Buffer.alloc(16))).toThrow()
  })
})
