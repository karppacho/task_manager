import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_CACHE, AUTH_BEGIN, AUTH_BOOTSTRAP, AUTH_CANCEL, AUTH_FINISHED, CONTENT_INVALIDATE, SESSION_ENDED, SESSION_STATE, type SessionState } from './shared'

function storage() {
  const items = new Map<string, string>()
  return { items, get length() { return items.size }, key: (index: number) => [...items.keys()][index] ?? null, removeItem: (key: string) => { items.delete(key) }, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } }
}
function tab() {
  const events = new EventTarget()
  return { events, addEventListener: events.addEventListener.bind(events) }
}
function fixture() {
  let remote: SessionState = { epoch: 'A', ended: false, expired: false }
  const worker = Object.assign(new EventTarget(), {
    controller: { postMessage: vi.fn((message: { type: string }, ports?: MessagePort[]) => {
      if (message.type === SESSION_STATE) { ports?.[0]?.postMessage({ ...remote, protocol: 2, authIds: [] }); ports?.[0]?.close() }
    }) },
  })
  const local = storage()
  const first = tab()
  const cacheDelete = vi.fn(async (_name: string) => true)
  vi.stubGlobal('localStorage', local)
  vi.stubGlobal('window', first)
  vi.stubGlobal('navigator', { serviceWorker: worker })
  vi.stubGlobal('caches', { delete: cacheDelete })
  return { worker, local, first, cacheDelete, setRemote: (state: SessionState) => { remote = state } }
}
beforeEach(() => vi.resetModules())
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

describe('persisted worker epoch and delayed messages', () => {
  it('a persisted content purge and subsequent handshakes keep auth identity and an unrelated in-flight mutation current', async () => {
    const f = fixture(), session = await import('./session')
    await session.synchronizeSession()
    const identity = session.sessionRevision(), closed = vi.fn()
    session.onSessionEnded(closed)
    const reply = f.worker.controller.postMessage.getMockImplementation()!
    f.worker.controller.postMessage.mockImplementation((message, ports) => {
      if (message.type !== CONTENT_INVALIDATE) return reply(message, ports)
      const remote = { epoch: 'A', ended: false, expired: false, contentRevision: 1 }
      f.setRemote(remote)
      // Also cover a persisted page state containing the new worker field (an older/newer tab can have written it).
      f.local.setItem('tm-session-state', JSON.stringify(remote))
      ports![0]!.postMessage({ epoch: 'A', accepted: true }); ports![0]!.close()
    })
    let started!: () => void, release!: () => void
    const entered = new Promise<void>((resolve) => { started = resolve }), gate = new Promise<void>((resolve) => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async () => { started(); await gate; return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }) }))
    const { request } = await import('../api/http'), content = await import('../personalData')
    const mutation = request('POST', '/users/unrelated/invite')
    await entered
    content.invalidateContent(['removed'], true)
    await content.contentReady()
    await session.synchronizeSession()
    expect(session.sessionRevision()).toBe(identity)
    expect(session.isCurrentSession(identity)).toBe(true)
    expect(closed).not.toHaveBeenCalled()
    release()
    await expect(mutation).resolves.toEqual({ ok: true })
    expect(session.sessionEpoch()).toBe('A')
  })

  it.each([false, true])('keeps auth paused when FINISHED arrives before its identity response (previous ended=%s)', async (ended) => {
    const f = fixture()
    f.setRemote({ epoch: 'R', ended, expired: ended })
    const session = await import('./session')
    await session.synchronizeSession()
    const pause = await import('./authPause')
    f.worker.controller.postMessage.mockImplementation((message, ports) => {
      const state = message.type === AUTH_BEGIN
        ? { epoch: 'R', ended, expired: ended, admitted: true, authIds: [] }
        : { epoch: 'B', ended: false, expired: false, authIds: [] }
      ports![0]!.postMessage({ ...state, protocol: 2 })
      ports![0]!.close()
    })
    const id = await session.prepareAuthPause('R')
    const expected = session.sessionRevision()
    f.worker.dispatchEvent(new MessageEvent('message', { data: {
      type: AUTH_FINISHED, id, epoch: 'R', state: { epoch: 'B', ended: false, expired: false, protocol: 2, authIds: [] },
    } }))
    expect(session.sessionEpoch()).toBe('R')
    expect(session.sessionEnded()).toBe(ended)
    expect(pause.hasAuthPause(id, 'R')).toBe(true)
    expect(session.isCurrentSession(expected)).toBe(false) // No old-epoch live admission while cookie B is already installed.
    expect(await session.startSession('B', expected)).toBe(true)
    await session.completeAuthPause(id, 'R')
    expect(session.sessionEpoch()).toBe('B')
    expect(session.sessionEnded()).toBe(false)
    expect(pause.hasAuthPause(id, 'R')).toBe(false)
  })
  it.each([false, true])('defers technical controllerchange during auth but real logout invalidates bootstrap (page already ended=%s)', async (ended) => {
    const f = fixture()
    f.setRemote({ epoch: 'A', ended, expired: false })
    const session = await import('./session')
    await session.synchronizeSession()
    f.worker.controller.postMessage.mockImplementation((message, ports) => {
      if (message.type === AUTH_BEGIN) { ports![0]!.postMessage({ epoch: 'A', ended, expired: false, admitted: true, protocol: 2, authIds: ['owner'] }); ports![0]!.close() }
    })
    const id = await session.prepareAuthPause('A')
    const before = session.sessionRevision()
    const calls = f.worker.controller.postMessage.mock.calls.length
    f.worker.dispatchEvent(new Event('controllerchange'))
    expect(f.worker.controller.postMessage).toHaveBeenCalledTimes(calls)
    let reply!: MessagePort
    f.worker.controller.postMessage.mockImplementation((message, ports) => { if (message.type === AUTH_BOOTSTRAP) reply = ports![0]! })
    const pending = session.bootstrapSession(id, 'u1', before)
    await vi.waitFor(() => expect(reply).toBeDefined())
    session.endSession(false)
    reply.postMessage({ epoch: 'B', ended: false, expired: false, accepted: true, protocol: 2, authIds: [] })
    reply.close()
    expect(await pending).toBe(false)
    expect(session.sessionEnded()).toBe(true)
    expect(f.worker.controller.postMessage).toHaveBeenCalledWith({ type: AUTH_CANCEL, id, epoch: 'B' })
  })

  it('rejects legacy state replies instead of reconciling shared pause records', async () => {
    const f = fixture()
    const session = await import('./session')
    await session.synchronizeSession()
    const pause = await import('./authPause')
    const id = pause.beginAuthPause('A')
    f.worker.controller.postMessage.mockImplementation((_message, ports) => {
      ports![0]!.postMessage({ epoch: 'A', ended: false, expired: false })
      ports![0]!.close()
    })
    await expect(session.synchronizeSession()).rejects.toBeInstanceOf(TypeError)
    expect(pause.hasAuthPause(id, 'A')).toBe(true)
    pause.finishAuthPause(id)
  })
  it('ignores an old SW END(A) queued before a fully accepted new login B, but applies current END(B)', async () => {
    const f = fixture()
    const session = await import('./session')
    await session.synchronizeSession()
    const closeScreen = vi.fn()
    session.onSessionEnded(closeScreen)
    const original = session.sessionRevision()
    session.endSession()
    const revokedA: SessionState = { epoch: 'R', ended: true, expired: true, previousEpoch: 'A' }
    f.setRemote(revokedA)
    await session.synchronizeSession()
    const loginBase = session.sessionRevision()
    f.setRemote({ epoch: 'B', ended: false, expired: false })
    expect(await session.startSession('B', loginBase)).toBe(true)
    const deletions = f.cacheDelete.mock.calls.length
    const closed = closeScreen.mock.calls.length
    f.worker.dispatchEvent(new MessageEvent('message', { data: { type: SESSION_ENDED, epoch: 'A', state: revokedA } }))
    expect(session.sessionEnded()).toBe(false)
    expect(session.sessionEpoch()).toBe('B')
    expect(f.cacheDelete).toHaveBeenCalledTimes(deletions)
    expect(closeScreen).toHaveBeenCalledTimes(closed)
    expect(await session.startSession('A', original)).toBe(false) // Late auth response cannot overwrite a newer accepted epoch.
    const revokedB: SessionState = { epoch: 'S', ended: true, expired: true, previousEpoch: 'B' }
    f.setRemote(revokedB)
    f.worker.dispatchEvent(new MessageEvent('message', { data: { type: SESSION_ENDED, epoch: 'B', state: revokedB } }))
    expect(session.sessionEnded()).toBe(true)
    expect(session.sessionEpoch()).toBe('S')
    expect(closeScreen).toHaveBeenLastCalledWith(true)
    expect(f.cacheDelete.mock.calls.every(([name]) => name === API_CACHE)).toBe(true)
    expect(f.worker.controller.postMessage).toHaveBeenCalledWith({ type: SESSION_ENDED, epoch: 'A', expired: true })
  })

  it('does not let a handshake or an auth response begun before local logout lift its known revocation', async () => {
    const f = fixture()
    const session = await import('./session')
    await session.synchronizeSession()
    const beforeLogout = session.sessionRevision()
    session.endSession(false)
    // A previous auth succeeded in the worker but its body/response reached the page after the user chose logout.
    f.setRemote({ epoch: 'B', ended: false, expired: false })
    expect(await session.startSession('B', beforeLogout)).toBe(false)
    await session.synchronizeSession()
    expect(session.sessionEnded()).toBe(true)
    expect(session.sessionEpoch()).toBe('B')
  })

  it('shares revocation across documents and reads the persisted worker state again on controllerchange/restart', async () => {
    const f = fixture()
    const first = await import('./session')
    await first.synchronizeSession()
    const closeFirst = vi.fn()
    first.onSessionEnded(closeFirst)
    vi.resetModules()
    vi.stubGlobal('window', tab())
    const second = await import('./session')
    second.endSession()
    const event = new Event('storage')
    Object.defineProperty(event, 'key', { value: 'tm-session-state' })
    f.first.events.dispatchEvent(event)
    expect(closeFirst).toHaveBeenCalledWith(true)
    const persisted: SessionState = { epoch: 'R', ended: true, expired: true, previousEpoch: 'A' }
    f.setRemote(persisted)
    f.worker.dispatchEvent(new Event('controllerchange'))
    await vi.waitFor(() => expect(second.sessionEpoch()).toBe('R'))
    vi.resetModules()
    vi.stubGlobal('window', tab())
    const restarted = await import('./session')
    await restarted.synchronizeSession()
    expect(restarted.sessionEpoch()).toBe('R')
    expect(restarted.sessionEnded()).toBe(true)
    expect(f.worker.controller.postMessage.mock.calls.every(([message]) => [SESSION_STATE, SESSION_ENDED].includes(message.type))).toBe(true)
  })

  it('does not overwrite accepted B with an older read-only handshake reply A', async () => {
    const f = fixture()
    const session = await import('./session')
    await session.synchronizeSession()
    let oldReply!: MessagePort
    f.worker.controller.postMessage.mockImplementationOnce((_message, ports) => { oldReply = ports![0]! })
    const late = session.synchronizeSession()
    f.setRemote({ epoch: 'B', ended: false, expired: false })
    expect(await session.startSession('B', session.sessionRevision())).toBe(true)
    oldReply.postMessage({ epoch: 'A', ended: false, expired: false, protocol: 2, authIds: [] })
    oldReply.close()
    await late
    expect(session.sessionEpoch()).toBe('B')
    expect(session.sessionEnded()).toBe(false)
  })

  it('remembers END(B) received before the delayed handshake reply introducing B', async () => {
    const f = fixture()
    const session = await import('./session')
    await session.synchronizeSession()
    let reply!: MessagePort
    f.worker.controller.postMessage.mockImplementationOnce((_message, ports) => { reply = ports![0]! })
    const pending = session.startSession('B', session.sessionRevision())
    await vi.waitFor(() => expect(reply).toBeDefined())
    f.worker.dispatchEvent(new MessageEvent('message', { data: {
      type: SESSION_ENDED, epoch: 'B', state: { epoch: 'R', ended: true, expired: true, previousEpoch: 'B' },
    } }))
    reply.postMessage({ epoch: 'B', ended: false, expired: false, protocol: 2, authIds: [] })
    reply.close()
    expect(await pending).toBe(false)
    expect(session.sessionEpoch()).toBe('A')
  })
})
