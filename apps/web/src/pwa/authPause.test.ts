import { afterEach, describe, expect, it, vi } from 'vitest'

const PREFIX = 'tm-auth-pause:'
const REVISION_KEY = 'tm-auth-revision:current'
const SESSION_KEY = 'tm-session-state'

function fixture() {
  const items = new Map<string, string>([[SESSION_KEY, JSON.stringify({ epoch: 'A', ended: false })]])
  const local = {
    get length() { return items.size },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { items.set(key, value) }),
    removeItem: vi.fn((key: string) => { items.delete(key) }),
    clear: () => items.clear(),
  }
  vi.stubGlobal('localStorage', local)
  const pending = () => [...items.entries()].filter(([key]) => key.startsWith(PREFIX))
  return { items, local, pending, session: items.get(SESSION_KEY) }
}

async function documentHelper() {
  vi.resetModules()
  const events = new EventTarget()
  vi.stubGlobal('window', { addEventListener: events.addEventListener.bind(events) })
  return { helper: await import('./authPause'), events }
}

function storageEvent(events: EventTarget, key: string) {
  const event = new Event('storage')
  Object.defineProperty(event, 'key', { value: key })
  events.dispatchEvent(event)
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules() })

describe('persistent auth pause coordination between documents', () => {
  it('keeps independent records for two documents and finishing one leaves the other paused', async () => {
    const f = fixture()
    const { helper: first } = await documentHelper()
    const { helper: second } = await documentHelper()
    const one = first.beginAuthPause('A'), two = second.beginAuthPause('A')
    expect(one).not.toBe(two)
    expect(f.pending()).toHaveLength(2)
    first.finishAuthPause(one)
    expect(first.hasAuthPause(one, 'A')).toBe(false)
    expect(first.hasAuthPause(two, 'A')).toBe(true)
    expect(second.authPaused('A')).toBe(true)
    expect(second.authPaused('B')).toBe(false)
    second.finishAuthPause(two)
    expect(first.authPaused('A')).toBe(false)
    expect(f.items.get(SESSION_KEY)).toBe(f.session)
  })

  it('has no ABA when two documents finish with controlled interleaving', async () => {
    const f = fixture()
    const { helper: first } = await documentHelper()
    const { helper: second } = await documentHelper()
    const before = first.authPauseRevision('A')
    const one = first.beginAuthPause('A'), two = second.beginAuthPause('A')
    const during = first.authPauseRevision('A')
    const remove = f.local.removeItem.getMockImplementation()!
    f.local.removeItem.mockImplementationOnce((key) => {
      second.finishAuthPause(two)
      remove(key)
    })
    first.finishAuthPause(one)
    expect(f.pending()).toHaveLength(0)
    expect(first.authPauseRevision('A')).not.toBe(before)
    expect(first.authPauseRevision('A')).not.toBe(during)
    expect(second.authPauseRevision('A')).toBe(first.authPauseRevision('A'))
  })

  it('never garbage-collects another operation revived while this operation finishes', async () => {
    const f = fixture()
    const { helper: first } = await documentHelper()
    const { helper: second } = await documentHelper()
    const one = first.beginAuthPause('A'), two = second.beginAuthPause('A')
    const remove = f.local.removeItem.getMockImplementation()!
    f.local.removeItem.mockImplementationOnce((key) => {
      second.refreshAuthPause(two, 'A')
      remove(key)
    })
    first.finishAuthPause(one)
    expect(second.hasAuthPause(two, 'A')).toBe(true)
    expect(first.authPaused('A')).toBe(true)
    expect(f.pending()).toHaveLength(1)
    expect(JSON.parse(f.pending()[0]![1]).phase).toBe('admitted')
  })

  it('changes revision on every admitted true-to-true refresh without accumulating old versions', async () => {
    const f = fixture()
    const { helper } = await documentHelper()
    const id = helper.beginAuthPause('A')
    helper.refreshAuthPause(id, 'A')
    const captured = helper.authPauseRevision('A')
    helper.refreshAuthPause(id, 'A')
    expect(helper.authPauseRevision('A')).not.toBe(captured)
    expect(helper.hasAuthPause(id, 'A')).toBe(true)
    expect(f.pending()).toHaveLength(1)
  })

  it('reasserts an admitted pause after an earlier compatible reconciliation removed its prepared guard', async () => {
    fixture()
    const { helper: observer } = await documentHelper()
    const { helper: owner } = await documentHelper()
    const id = owner.beginAuthPause('A')
    const captured = observer.authPauseRevision('A')
    observer.reconcileAuthPauses('A', [], captured)
    expect(observer.authPaused('A')).toBe(false)
    owner.refreshAuthPause(id, 'A')
    expect(observer.hasAuthPause(id, 'A')).toBe(true)
    expect(observer.authPauseRevision('A')).not.toBe(captured)
  })

  it('rejects a stale absent-id handshake delivered after the ACK refresh', async () => {
    fixture()
    const { helper: observer } = await documentHelper()
    const { helper: owner } = await documentHelper()
    const id = owner.beginAuthPause('A')
    const captured = observer.authPauseRevision('A')
    owner.refreshAuthPause(id, 'A')
    observer.reconcileAuthPauses('A', [], captured)
    expect(owner.hasAuthPause(id, 'A')).toBe(true)
  })

  it('keeps a late admitted version even when ACK arrives immediately after the reconciliation marker guard', async () => {
    const f = fixture()
    const { helper: observer } = await documentHelper()
    const { helper: owner } = await documentHelper()
    const id = owner.beginAuthPause('A')
    const captured = observer.authPauseRevision('A')
    const get = f.local.getItem.getMockImplementation()!
    let inserted = false
    f.local.getItem.mockImplementation((key) => {
      const value = get(key)
      if (key === REVISION_KEY && !inserted) {
        inserted = true
        owner.refreshAuthPause(id, 'A')
      }
      return value // The observer read the old marker before the other document resumed.
    })
    observer.reconcileAuthPauses('A', [], captured)
    expect(inserted).toBe(true)
    expect(observer.hasAuthPause(id, 'A')).toBe(true)
    expect(f.pending()).toHaveLength(1)
    expect(JSON.parse(f.pending()[0]![1]).phase).toBe('admitted')
  })

  it('restores after reload and reconciles only with an explicit compatible-handshake revision', async () => {
    fixture()
    const { helper: original } = await documentHelper()
    const id = original.beginAuthPause('A')
    original.refreshAuthPause(id, 'A')
    const { helper: reloaded } = await documentHelper()
    expect(reloaded.hasAuthPause(id, 'A')).toBe(true)
    reloaded.reconcileAuthPauses('A', []) // Old/unconfirmed callers cannot authorize destructive cleanup.
    expect(reloaded.authPaused('A')).toBe(true)
    const captured = reloaded.authPauseRevision('A')
    reloaded.reconcileAuthPauses('A', [id], captured)
    expect(reloaded.authPaused('A')).toBe(true)
    reloaded.reconcileAuthPauses('A', [], captured)
    expect(reloaded.authPaused('A')).toBe(false)
    expect(reloaded.authPauseRevision('A')).not.toBe(captured)
  })

  it.each(['prepared', 'revision', 'admitted'] as const)('throws before auth dispatch if the %s storage write fails, without clearing active A', async (where) => {
    const f = fixture()
    const { helper } = await documentHelper()
    const sendAuth = vi.fn()
    const set = f.local.setItem.getMockImplementation()!
    f.local.setItem.mockImplementation((key, value) => {
      if ((where === 'prepared' && key.endsWith(':prepared')) || (where === 'revision' && key === REVISION_KEY) ||
        (where === 'admitted' && key.endsWith(':admitted'))) throw new DOMException('Storage is full', 'QuotaExceededError')
      set(key, value)
    })
    const attempt = () => {
      const id = helper.beginAuthPause('A')
      helper.refreshAuthPause(id, 'A')
      sendAuth()
    }
    expect(attempt).toThrow(TypeError)
    expect(attempt).toThrow('Разрешите хранилище сайта')
    expect(sendAuth).not.toHaveBeenCalled()
    expect(helper.authPaused('A')).toBe(false)
    expect(f.items.get(SESSION_KEY)).toBe(f.session)
  })

  it('fails closed without localStorage and retains a pending pause if completing it cannot persist a revision', async () => {
    const f = fixture()
    const { helper } = await documentHelper()
    vi.stubGlobal('localStorage', undefined)
    expect(() => helper.beginAuthPause('A')).toThrow(TypeError)
    vi.stubGlobal('localStorage', f.local)
    const id = helper.beginAuthPause('A')
    f.local.setItem.mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(() => helper.finishAuthPause(id)).toThrow(TypeError)
    expect(helper.hasAuthPause(id, 'A')).toBe(true)
    expect(f.items.get(SESSION_KEY)).toBe(f.session)
  })

  it('notifies its document and listens to record/revision changes from other documents, with unsubscribe', async () => {
    const f = fixture()
    const { helper, events } = await documentHelper()
    const listener = vi.fn()
    const unsubscribe = helper.onAuthPauseChange(listener)
    const id = helper.beginAuthPause('A')
    expect(listener).toHaveBeenCalled()
    listener.mockClear()
    storageEvent(events, f.pending()[0]![0])
    storageEvent(events, REVISION_KEY)
    storageEvent(events, SESSION_KEY)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    helper.finishAuthPause(id)
    storageEvent(events, REVISION_KEY)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('keeps storage bounded across completed operations and different epochs without cross-epoch GC', async () => {
    const f = fixture()
    const { helper } = await documentHelper()
    const revisions = new Set<string>()
    for (let index = 0; index < 40; index += 1) {
      const epoch = `epoch-${index}`
      const id = helper.beginAuthPause(epoch)
      helper.refreshAuthPause(id, epoch)
      revisions.add(helper.authPauseRevision(epoch))
      helper.finishAuthPause(id)
      expect(f.pending()).toHaveLength(0)
    }
    expect(revisions.size).toBe(40)
    expect([...f.items.keys()].sort()).toEqual([REVISION_KEY, SESSION_KEY].sort())
  })
})
