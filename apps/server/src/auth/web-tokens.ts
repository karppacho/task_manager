import { createHmac, hkdfSync } from 'node:crypto'

export const WEB_ACCESS_TTL_MS = 15 * 60_000
export const WEB_REFRESH_GRACE_MS = 30_000

/** A dedicated subkey; changing the deployment encryption key invalidates its web refresh credentials too. */
export function webTokenKey(encryptionKey: Buffer): Buffer {
  if (encryptionKey.length !== 32) throw new Error('Encryption key must be 32 bytes')
  return Buffer.from(hkdfSync('sha256', encryptionKey, 'task-manager/web-refresh/v1', 'token-pair', 32))
}

/** Reconstruct a committed generation for an idempotent grace reply, without keeping either plaintext token. */
export function webTokenPair(id: string, key: Buffer): { accessToken: string; refreshToken: string } {
  if (key.length !== 32) throw new Error('Web token key must be 32 bytes')
  const token = (kind: 'access' | 'refresh') => createHmac('sha256', key).update(`web/${kind}/v1:${id}`).digest('base64url')
  return { accessToken: token('access'), refreshToken: token('refresh') }
}
