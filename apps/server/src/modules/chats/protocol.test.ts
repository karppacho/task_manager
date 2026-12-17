import { LIVE_PROTOCOL } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { closeUpgradeError, protocolOf } from './routes'
import { apiError } from '../../http/errors'

// The protocol of a live socket is what it asks for with ?v= when it opens (/api/ws?v=2); the app before «Долг» 16 asks for nothing.
describe('the protocol a socket asks for', () => {
  it('is the one asked for, up to the newest this server speaks', () => {
    expect(LIVE_PROTOCOL).toBe(2)
    expect(protocolOf({ v: '2' })).toBe(2)
    expect(protocolOf({ v: '1' })).toBe(1)
    expect(protocolOf({ v: '3' }), 'a newer app is given the newest this server speaks').toBe(2)
  })

  it('is the first for an app that asks for nothing, or for something that is no protocol', () => {
    expect(protocolOf({})).toBe(1)
    expect(protocolOf(undefined)).toBe(1)
    expect(protocolOf(null)).toBe(1)
    expect(protocolOf({ v: '' })).toBe(1)
    expect(protocolOf({ v: 'two' })).toBe(1)
    expect(protocolOf({ v: '2.5' })).toBe(1)
    expect(protocolOf({ v: '0' })).toBe(1)
    expect(protocolOf({ v: '-2' })).toBe(1)
    expect(protocolOf({ v: ['2', '2'] }), 'asked twice').toBe(1)
  })
})

describe('an error after a websocket upgrade', () => {
  it('uses 4401 only for an authenticated server session check, never for transport or DB errors', () => {
    const closes: unknown[][] = []
    const socket = { close: (...args: unknown[]) => { closes.push(args) } }
    for (const failure of [new Error('database unavailable'), new Error('ECONNRESET'), apiError(403, 'forbidden')]) closeUpgradeError(socket as never, failure)
    closeUpgradeError(socket as never, apiError(401, 'unauthorized'))
    expect(closes).toEqual([
      [1011, 'temporary failure'], [1011, 'temporary failure'], [1011, 'temporary failure'], [4401, 'session ended'],
    ])
  })
})
