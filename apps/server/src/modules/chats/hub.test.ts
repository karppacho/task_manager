import { EventEmitter } from 'node:events'
import type { Actor, AdminRight, Task, WsEvent } from '@task-manager/shared/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUFFER_LIMIT_BYTES, forOldApp, LiveHub, SESSION_ENDED_CODE, TEMPORARY_FAILURE_CODE, type LiveClient } from './hub'

// The live channel registry without a database: sockets are fakes, reads of the rights are promises the test settles itself.

function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    closes: [] as { code: number; reason: string }[],
    send() {},
    ping() {},
    terminate() {},
    close(code: number, reason: string) {
      socket.closes.push({ code, reason })
    },
  })
  return socket
}
type FakeSocket = ReturnType<typeof fakeSocket>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const actor = (id: string, ...rights: AdminRight[]): Actor => ({ id, role: 'member', isAdmin: false, rights })
const answer = (...people: Actor[]) => new Map(people.map((person) => [person.id, person]))
const open = (hub: LiveHub, client: LiveClient): FakeSocket => {
  const socket = fakeSocket()
  hub.add(socket as never, client)
  return socket
}
const rightsOf = (hub: LiveHub, id: string) => hub.connected().find((person) => person.id === id)?.rights
const ENDED = { code: SESSION_ENDED_CODE, reason: 'session ended' }

afterEach(() => {
  vi.useRealTimers()
})

describe('a refresh and the heartbeat', () => {
  it('lays the new rights over the old ones at once, and drops the person who is gone', async () => {
    const hub = new LiveHub(60_000)
    const socket = open(hub, actor('u1'))
    await hub.refresh(['u1'], async () => answer(actor('u1', 'see_all_tasks')))
    expect(rightsOf(hub, 'u1')).toEqual(['see_all_tasks'])
    expect(socket.closes).toEqual([])
    await hub.refresh(['u1'], async () => new Map())
    expect(socket.closes).toEqual([ENDED])
  })

  it('does not read anyone who is not connected', async () => {
    const hub = new LiveHub(60_000)
    open(hub, actor('u1'))
    const load = vi.fn(async () => new Map<string, Actor>())
    await hub.refresh(['u2'], load)
    expect(load).not.toHaveBeenCalled()
  })

  it('takes what a heartbeat read, when no refresh came in meanwhile', async () => {
    vi.useFakeTimers()
    const hub = new LiveHub(30_000)
    const read = deferred<Actor | null>()
    open(hub, { ...actor('u1'), resolve: () => read.promise })
    await vi.advanceTimersByTimeAsync(30_000)
    read.resolve(actor('u1', 'see_pulse'))
    await vi.advanceTimersByTimeAsync(0)
    expect(rightsOf(hub, 'u1')).toEqual(['see_pulse'])
  })

  it('does not let a heartbeat that read before the change lay the old rights over the new ones', async () => {
    vi.useFakeTimers()
    const hub = new LiveHub(30_000)
    const read = deferred<Actor | null>()
    open(hub, { ...actor('u1', 'see_pulse'), resolve: () => read.promise })
    // The heartbeat starts reading; the rights change and the refresh is done; only then the older read ends.
    await vi.advanceTimersByTimeAsync(30_000)
    await hub.refresh(['u1'], async () => answer(actor('u1')))
    expect(rightsOf(hub, 'u1')).toEqual([])
    read.resolve(actor('u1', 'see_pulse'))
    await vi.advanceTimersByTimeAsync(0)
    expect(rightsOf(hub, 'u1'), 'the stale read must not win').toEqual([])
  })

  it('does not let an earlier refresh that ends later lay its older answer over a newer one', async () => {
    const hub = new LiveHub(60_000)
    open(hub, actor('u1'))
    const first = deferred<Map<string, Actor>>()
    const second = deferred<Map<string, Actor>>()
    const earlier = hub.refresh(['u1'], () => first.promise)
    const later = hub.refresh(['u1'], () => second.promise)
    second.resolve(answer(actor('u1', 'edit_tasks')))
    await later
    first.resolve(answer(actor('u1', 'see_pulse')))
    await earlier
    expect(rightsOf(hub, 'u1')).toEqual(['edit_tasks'])
  })
})

describe('a refresh that cannot read the rights', () => {
  it('bounds pending DB checks and treats a failed heartbeat read as temporary rather than ended credentials', async () => {
    vi.useFakeTimers()
    const hub = new LiveHub(30_000)
    const read = deferred<Actor | null>()
    const resolve = vi.fn(() => read.promise)
    const socket = open(hub, { ...actor('u1'), resolve })
    await vi.advanceTimersByTimeAsync(30_000)
    socket.emit('pong')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(resolve).toHaveBeenCalledTimes(1)
    read.reject(new Error('database unavailable'))
    await vi.advanceTimersByTimeAsync(0)
    expect(socket.closes).toEqual([{ code: TEMPORARY_FAILURE_CODE, reason: 'temporary failure' }])
    socket.emit('close', 1011)
  })
  it('closes only their sockets with a temporary failure; a DB outage does not claim credentials ended', async () => {
    const hub = new LiveHub(60_000)
    const phone = open(hub, actor('u1'))
    const laptop = open(hub, actor('u1'))
    const other = open(hub, actor('u2'))
    await expect(
      hub.refresh(['u1'], async () => {
        throw new Error('database is down')
      }),
    ).rejects.toThrow('database is down')
    expect(phone.closes).toEqual([{ code: TEMPORARY_FAILURE_CODE, reason: 'temporary failure' }])
    expect(laptop.closes).toEqual([{ code: TEMPORARY_FAILURE_CODE, reason: 'temporary failure' }])
    expect(other.closes).toEqual([])
  })

  it('leaves a socket alone that a newer refresh has taken over', async () => {
    const hub = new LiveHub(60_000)
    const socket = open(hub, actor('u1'))
    const first = deferred<Map<string, Actor>>()
    const earlier = hub.refresh(['u1'], () => first.promise)
    await hub.refresh(['u1'], async () => answer(actor('u1', 'edit_tasks')))
    first.reject(new Error('database is down'))
    await expect(earlier).rejects.toThrow('database is down')
    expect(socket.closes, 'the newer refresh decides').toEqual([])
    expect(rightsOf(hub, 'u1')).toEqual(['edit_tasks'])
  })
})

describe('closing the channels of a session', () => {
  it('closes the sockets opened with that session, not the same person’s other sessions, not those of anyone else', () => {
    const hub = new LiveHub(60_000)
    const tab = open(hub, { ...actor('u1'), sessionId: 's1' })
    const secondTab = open(hub, { ...actor('u1'), sessionId: 's1' })
    const phone = open(hub, { ...actor('u1'), sessionId: 's2' })
    const stranger = open(hub, { ...actor('u2'), sessionId: 's3' })
    const unknown = open(hub, actor('u1'))
    hub.closeSessions(['s1'])
    expect(tab.closes).toEqual([ENDED])
    expect(secondTab.closes).toEqual([ENDED])
    expect(phone.closes).toEqual([])
    expect(stranger.closes).toEqual([])
    expect(unknown.closes, 'a socket whose session the hub does not know is left to the heartbeat').toEqual([])
  })
})

/** A socket that keeps what it was sent, and says how much it still has to write out. */
function recordingSocket(bufferedAmount = 0) {
  const socket = Object.assign(fakeSocket(), {
    bufferedAmount,
    sent: [] as WsEvent[],
    terminated: 0,
  })
  socket.send = ((frame: string) => void socket.sent.push(JSON.parse(frame) as WsEvent)) as () => void
  socket.terminate = () => {
    socket.terminated += 1
    // What ws does: the socket is closing at once, so nothing more is written to it.
    socket.readyState = 2
  }
  return socket
}

const task = { id: 't1', title: 'Задача' } as Task

describe('the events about tasks in the two protocols', () => {
  it('writes a task that is gone from someone, and a command to load the list again, the way an app before «Долг» 16 knows them', () => {
    expect(forOldApp({ type: 'task.changed', taskId: 't1', task })).toEqual({ type: 'task.changed', taskId: 't1' })
    expect(forOldApp({ type: 'task.changed', taskId: 't1' })).toEqual({ type: 'task.changed', taskId: 't1' })
    expect(forOldApp({ type: 'task.removed', taskId: 't1' })).toEqual({ type: 'task.changed', taskId: 't1' })
    expect(forOldApp({ type: 'tasks.resync' })).toEqual({ type: 'directory.changed' })
    // Everything else is the same in both.
    expect(forOldApp({ type: 'directory.changed' })).toEqual({ type: 'directory.changed' })
    expect(forOldApp({ type: 'chat.changed', chatId: 'c1' })).toEqual({ type: 'chat.changed', chatId: 'c1' })
  })

  it('gives each socket the form of the protocol it opened with, to the same person or to everyone', () => {
    const hub = new LiveHub(60_000)
    const fresh = recordingSocket()
    const old = recordingSocket()
    const stranger = recordingSocket()
    hub.add(fresh as never, { ...actor('u1'), protocol: 2 })
    // The same person, an app that has not been updated: no protocol at all.
    hub.add(old as never, actor('u1'))
    hub.add(stranger as never, { ...actor('u2'), protocol: 2 })

    hub.publish(['u1'], { type: 'task.changed', taskId: 't1', task })
    hub.publish(['u1'], { type: 'task.removed', taskId: 't2' })
    hub.publish(['u1'], { type: 'tasks.resync' })
    expect(fresh.sent).toEqual([{ type: 'task.changed', taskId: 't1', task }, { type: 'task.removed', taskId: 't2' }, { type: 'tasks.resync' }])
    expect(old.sent).toEqual([{ type: 'task.changed', taskId: 't1' }, { type: 'task.changed', taskId: 't2' }, { type: 'directory.changed' }])
    expect(stranger.sent, 'not asked').toEqual([])

    hub.broadcast({ type: 'tasks.resync' })
    expect(fresh.sent.at(-1)).toEqual({ type: 'tasks.resync' })
    expect(old.sent.at(-1)).toEqual({ type: 'directory.changed' })
    expect(stranger.sent).toEqual([{ type: 'tasks.resync' }])
  })

  it('writes each frame once per protocol, however many sockets get it', () => {
    const hub = new LiveHub(60_000)
    for (let i = 0; i < 5; i += 1) hub.add(recordingSocket() as never, { ...actor(`u${i}`), protocol: 2 })
    for (let i = 5; i < 8; i += 1) hub.add(recordingSocket() as never, actor(`u${i}`))
    const stringify = vi.spyOn(JSON, 'stringify')
    hub.broadcast({ type: 'task.changed', taskId: 't1', task })
    expect(stringify).toHaveBeenCalledTimes(2)
    stringify.mockRestore()
  })
})

describe('a socket that does not keep up', () => {
  it('is cut off, and not sent the event, when it has more than the limit unsent', () => {
    const hub = new LiveHub(60_000)
    const slow = recordingSocket(BUFFER_LIMIT_BYTES + 1)
    const keeping = recordingSocket(10)
    hub.add(slow as never, { ...actor('u1'), protocol: 2 })
    hub.add(keeping as never, { ...actor('u2'), protocol: 2 })

    hub.publish(['u1', 'u2'], { type: 'task.changed', taskId: 't1', task })
    expect(slow.sent).toEqual([])
    expect(slow.terminated, 'terminate, not close: a closing handshake would wait behind the same buffer').toBe(1)
    expect(slow.closes).toEqual([])
    expect(keeping.sent).toHaveLength(1)
    expect(keeping.terminated).toBe(0)

    // It is cut off once: the next event finds it closing.
    hub.broadcast({ type: 'directory.changed' })
    expect(slow.terminated).toBe(1)
    expect(slow.sent).toEqual([])
  })

  it('is sent the event while it has exactly the limit unsent, and an old app is cut off by the same rule', () => {
    const hub = new LiveHub(60_000)
    const edge = recordingSocket(BUFFER_LIMIT_BYTES)
    const oldSlow = recordingSocket(BUFFER_LIMIT_BYTES + 1)
    hub.add(edge as never, actor('u1'))
    hub.add(oldSlow as never, actor('u2'))
    hub.broadcast({ type: 'directory.changed' })
    expect(edge.sent).toEqual([{ type: 'directory.changed' }])
    expect(oldSlow.terminated).toBe(1)
  })

  it('takes the limit from the constructor, so a test needs no megabyte', () => {
    const hub = new LiveHub(60_000, 100)
    const socket = recordingSocket(101)
    hub.add(socket as never, actor('u1'))
    hub.publish(['u1'], { type: 'directory.changed' })
    expect(socket.terminated).toBe(1)
  })

  it('removes a cut-off socket when it closes, as any other', () => {
    const hub = new LiveHub(60_000, 100)
    const socket = recordingSocket(101)
    hub.add(socket as never, actor('u1'))
    hub.publish(['u1'], { type: 'directory.changed' })
    socket.emit('close')
    expect(hub.size).toBe(0)
    expect(hub.connected()).toEqual([])
  })
})
