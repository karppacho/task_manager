import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatDraftKey, clearDrafts, loadDraft, newTaskDraftKey, purgeTaskDrafts, reconcileTaskDrafts, saveDraft, subtaskDraftKey } from './drafts'

// Unsent texts on a device two people may share: who finds what, and what «Выйти» leaves behind.

/** A localStorage kept in a Map. */
function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial))
  return {
    entries,
    get length() {
      return entries.size
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, String(value)),
    removeItem: (key: string) => void entries.delete(key),
  }
}

/** The page of the test: `window.localStorage` is this storage. */
function useStorage(storage: unknown = memoryStorage()) {
  vi.stubGlobal('window', { localStorage: storage })
  return storage as ReturnType<typeof memoryStorage>
}

afterEach(() => vi.unstubAllGlobals())

const ANNA = '11111111-1111-4111-8111-111111111111'
const BORIS = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'

describe('loadDraft and saveDraft', () => {
  it('purges task chat and subtask drafts for every local user, preserving unrelated chats and new-task drafts', () => {
    const storage = useStorage()
    const keys = [chatDraftKey(ANNA, TASK), subtaskDraftKey(ANNA, TASK), chatDraftKey(BORIS, TASK)]
    for (const key of [...keys, chatDraftKey(ANNA, 'general'), newTaskDraftKey(ANNA)]) saveDraft(key, 'Private draft')
    purgeTaskDrafts([TASK], storage)
    for (const key of keys) expect(loadDraft(key)).toBeNull()
    expect(loadDraft(chatDraftKey(ANNA, 'general'))).toBe('Private draft')
    expect(loadDraft(newTaskDraftKey(ANNA))).toBe('Private draft')
  })

  it('ordinary visibility loss/reconciliation affects only the current account; permanent removal clears both accounts', async () => {
    const storage = useStorage()
    for (const who of [ANNA, BORIS]) for (const key of [chatDraftKey(who, TASK), subtaskDraftKey(who, TASK)]) saveDraft(key, who)
    purgeTaskDrafts([TASK], storage, ANNA)
    expect(loadDraft(chatDraftKey(ANNA, TASK))).toBeNull()
    expect(loadDraft(chatDraftKey(BORIS, TASK))).toBe(BORIS)
    saveDraft(chatDraftKey(ANNA, TASK), ANNA)
    await reconcileTaskDrafts(ANNA, async () => ({ tasks: [] }))
    expect(loadDraft(chatDraftKey(ANNA, TASK))).toBeNull()
    expect(loadDraft(subtaskDraftKey(BORIS, TASK))).toBe(BORIS)
    purgeTaskDrafts([TASK], storage)
    expect(loadDraft(chatDraftKey(BORIS, TASK))).toBeNull()
    expect(loadDraft(subtaskDraftKey(BORIS, TASK))).toBeNull()
  })

  it('keep a value as JSON under the draft prefix, and give it back whole', () => {
    const storage = useStorage()
    saveDraft('chat:general', 'Привет')
    saveDraft('new-task:a', { title: 'Отчёт', dueDate: '2026-11-10', coexecutorIds: ['x', 'y'] })
    expect(storage.entries.get('tm:draft:chat:general')).toBe('"Привет"')
    expect(loadDraft<string>('chat:general')).toBe('Привет')
    expect(loadDraft('new-task:a')).toEqual({ title: 'Отчёт', dueDate: '2026-11-10', coexecutorIds: ['x', 'y'] })
  })

  it('remove the draft when the value is null, and know nothing of a key that was never saved', () => {
    const storage = useStorage()
    saveDraft('chat:general', 'text')
    saveDraft('chat:general', null)
    expect(storage.entries.size).toBe(0)
    expect(loadDraft('chat:general')).toBeNull()
    expect(loadDraft('never')).toBeNull()
  })

  it('treat an entry that is not JSON as no draft', () => {
    useStorage(memoryStorage({ 'tm:draft:chat:general': '{broken' }))
    expect(loadDraft('chat:general')).toBeNull()
  })

  it('carry on without a storage, or with one that refuses (private mode, quota)', () => {
    // No window at all.
    expect(loadDraft('chat:general')).toBeNull()
    expect(() => saveDraft('chat:general', 'text')).not.toThrow()
    expect(() => clearDrafts()).not.toThrow()
    // A storage that throws on every call.
    const refusing = () => {
      throw new Error('QuotaExceededError')
    }
    useStorage({ get length() { return refusing() }, key: refusing, getItem: refusing, setItem: refusing, removeItem: refusing })
    expect(loadDraft('chat:general')).toBeNull()
    expect(() => saveDraft('chat:general', 'text')).not.toThrow()
    expect(() => saveDraft('chat:general', null)).not.toThrow()
    expect(() => clearDrafts()).not.toThrow()
  })
})

describe('draft keys', () => {
  it('carry the id of the person: two people on one browser never find or overwrite each other’s text', () => {
    const storage = useStorage()
    const kinds: [string, (me: string) => string][] = [
      ['chat', (me) => chatDraftKey(me, 'general')],
      ['task chat', (me) => chatDraftKey(me, TASK)],
      ['subtask', (me) => subtaskDraftKey(me, TASK)],
      ['new task', (me) => newTaskDraftKey(me)],
      ['new task for a colleague', (me) => newTaskDraftKey(me, 'colleague')],
    ]
    for (const [kind, keyOf] of kinds) {
      expect(keyOf(ANNA), kind).toContain(ANNA)
      expect(keyOf(ANNA), kind).not.toBe(keyOf(BORIS))
      saveDraft(keyOf(ANNA), `Anna: ${kind}`)
      // Boris at the same screen sees none of it, and what he writes does not touch Anna's.
      expect(loadDraft(keyOf(BORIS)), kind).toBeNull()
      saveDraft(keyOf(BORIS), `Boris: ${kind}`)
      expect(loadDraft(keyOf(ANNA)), kind).toBe(`Anna: ${kind}`)
    }
    expect(storage.entries.size).toBe(kinds.length * 2)
  })

  it('keep the shape of the new-task keys: drafts saved before are still found', () => {
    expect(newTaskDraftKey('me')).toBe('new-task:me')
    expect(newTaskDraftKey('me', 'x')).toBe('new-task:me:for:x')
  })

  it('tell the chats and the tasks apart', () => {
    expect(chatDraftKey(ANNA, 'general')).not.toBe(chatDraftKey(ANNA, TASK))
    expect(chatDraftKey(ANNA, TASK)).not.toBe(subtaskDraftKey(ANNA, TASK))
  })
})

describe('clearDrafts («Выйти»)', () => {
  it('removes the drafts of everyone, the old ones without an id too, and leaves everything else of the storage', () => {
    const storage = useStorage(
      memoryStorage({
        'tm:draft:new-task:anna': '{"title":"x"}',
        'tm:draft:chat:general': '"before the ids"',
        [`tm:draft:subtask:${TASK}`]: '{}',
        'menu.units': 'open',
        'tasks.view': 'board',
        'roadmap.scale': 'weeks',
      }),
    )
    saveDraft(chatDraftKey(ANNA, 'general'), 'Anna’s message')
    saveDraft(chatDraftKey(BORIS, 'general'), 'Boris’s message')
    clearDrafts()
    expect([...storage.entries.keys()].sort()).toEqual(['menu.units', 'roadmap.scale', 'tasks.view'])
    expect(loadDraft(chatDraftKey(ANNA, 'general'))).toBeNull()
  })

  it('removes them all however many there are between other entries (the keys shift as they go)', () => {
    const initial: Record<string, string> = {}
    for (let i = 0; i < 30; i += 1) {
      initial[`tm:draft:chat:${i}`] = '"x"'
      initial[`other.${i}`] = 'keep'
    }
    const storage = useStorage(memoryStorage(initial))
    clearDrafts()
    expect([...storage.entries.keys()].every((key) => key.startsWith('other.'))).toBe(true)
    expect(storage.entries.size).toBe(30)
  })

  it('takes the storage to empty as a parameter too, and does nothing for an empty one', () => {
    const storage = memoryStorage({ 'tm:draft:a': '1', b: '2' })
    clearDrafts(storage)
    expect([...storage.entries.keys()]).toEqual(['b'])
    expect(() => clearDrafts(memoryStorage())).not.toThrow()
  })
})

describe('«Сессия закончилась»', () => {
  it('keeps the drafts: the same person signing in again finds them where they left them', () => {
    useStorage()
    saveDraft(chatDraftKey(ANNA, 'general'), 'half a thought')
    saveDraft(subtaskDraftKey(ANNA, TASK), { title: 'Позвонить' })
    // Nothing runs on a 401 but the login screen; then Anna signs in again.
    expect(loadDraft(chatDraftKey(ANNA, 'general'))).toBe('half a thought')
    expect(loadDraft(subtaskDraftKey(ANNA, TASK))).toEqual({ title: 'Позвонить' })
  })
})
