import { afterEach, describe, expect, it, vi } from 'vitest'
import { acceptWorkspaceResponse, clearWorkspaceFreshness, rememberWorkspaceResponse, workspaceFreshness, workspaceReceived, workspaceStale } from './freshness'
import { formatStamp } from './OfflineBanner'
import { CACHED_AT_HEADER } from './shared'

afterEach(() => { clearWorkspaceFreshness(); vi.unstubAllGlobals() })

describe('displayed workspace freshness', () => {
  it('marks an already open board stale when live is lost even while navigator.onLine remains true', () => {
    vi.stubGlobal('navigator', { onLine: true })
    const received = new Date('2026-11-05T10:11:12Z')
    workspaceReceived(new Response('{}'), received)
    workspaceStale()
    expect(navigator.onLine).toBe(true)
    expect(workspaceFreshness()).toEqual({ stale: true, snapshotAt: received })
    // Repeated failures and a socket reopening cannot change the last successfully received snapshot.
    workspaceStale()
    expect(workspaceFreshness().snapshotAt).toBe(received)
  })

  it('marks cached replies stale and clears the warning only when a fresh complete snapshot arrives', () => {
    const cachedAt = '2026-11-05T09:00:00Z'
    workspaceReceived(new Response('{}', { headers: { [CACHED_AT_HEADER]: cachedAt } }))
    expect(workspaceFreshness()).toEqual({ stale: true, snapshotAt: new Date(cachedAt) })
    workspaceStale()
    const restoredAt = new Date('2026-11-05T10:30:00Z')
    workspaceReceived(new Response('{}'), restoredAt)
    expect(workspaceFreshness()).toEqual({ stale: false, snapshotAt: restoredAt })
  })

  it('does not let the metadata of a discarded late request clear the warning or move the displayed snapshot time', () => {
    const displayed = { tasks: ['visible'] }
    const late = { tasks: ['discarded old request'] }
    rememberWorkspaceResponse(displayed, new Response('{}', { headers: { [CACHED_AT_HEADER]: '2026-11-05T09:00:00Z' } }))
    acceptWorkspaceResponse(displayed)
    workspaceStale() // A newer refresh failed; MainScreen rejects the older load by loadId.
    rememberWorkspaceResponse(late, new Response('{}'))
    expect(workspaceFreshness()).toEqual({ stale: true, snapshotAt: new Date('2026-11-05T09:00:00Z') })
  })
})

describe('offline snapshot time in Moscow', () => {
  it('uses Moscow time and the Moscow calendar day across midnight and New Year', () => {
    expect(formatStamp(new Date('2026-11-05T20:50:00Z'), new Date('2026-11-05T21:10:00Z'))).toBe('05.11, 23:50')
    expect(formatStamp(new Date('2026-11-05T21:05:00Z'), new Date('2026-11-05T21:10:00Z'))).toBe('00:05')
    expect(formatStamp(new Date('2026-12-31T20:55:00Z'), new Date('2026-12-31T21:05:00Z'))).toBe('31.12.2026, 23:55')
  })
})
