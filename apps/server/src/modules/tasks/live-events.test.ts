import type { AddressInfo } from 'node:net'
import type { AttachmentDto, Task, WsEvent } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { AttachmentService } from '../attachments/service'
import { liveHub } from '../chats/hub'
import { publishTaskChanged } from '../chats/service'
import { loadActors } from '../rights/actor'
import type { FileStorage } from '../../storage'

/**
 * What the connected people hear when a task changes («Долг» 16): the task itself, to those who see it and nobody else; the id of a
 * task that is gone from someone, and nothing more; «load the list again» when who takes part in a family has changed; and the old
 * events for an app that has not been updated. Real sockets against the real app, the company of test/company.ts:
 *
 *   o (owner)
 *   ├ d1 ─ m1 ─ e1, e2          adm (administrator, under m2) sees every task
 *   │    └ l2
 *   ├ d2 ─ m2 ─ e3, adm
 *   └ z
 *
 * After each action a message goes to the general chat, which every socket receives: whatever a socket was sent for the action came
 * before it, so what it heard is exactly the list up to that message — silence is checked, not waited for.
 */
const TABS: Person[] = ['o', 'd1', 'd2', 'z', 'm1', 'l2', 'e1', 'e2', 'm2', 'e3', 'adm']
/** Apps from before «Долг» 16, open besides: the same people, the old protocol. */
const OLD_TABS: Person[] = ['m1', 'e3']

type Heard = Record<string, WsEvent[]>

describe.skipIf(!TEST_DATABASE_URL)('live events about tasks', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let base: string
  const lines: Record<string, unknown>[] = []
  const tabs: { name: string; who: Person; socket: WebSocket; frames: WsEvent[] }[] = []

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db, logStream: { write: (line) => void lines.push(JSON.parse(line)) } })
    await app.ready()
    company = await createCompany(testDb, app)
    await app.listen({ port: 0, host: '127.0.0.1' })
    base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`
    for (const who of TABS) tabs.push(await open(who, who, `${base}?v=2`))
    for (const who of OLD_TABS) tabs.push(await open(who, `${who}-old`, base))
  }, 60_000)

  afterAll(async () => {
    for (const tab of tabs) tab.socket.close()
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  afterEach(() => vi.restoreAllMocks())

  async function open(who: Person, name: string, url: string) {
    const socket = new WebSocket(url, { headers: { cookie: `tm_session=${company.tokens[who]}` } })
    const frames: WsEvent[] = []
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as WsEvent))
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    return { name, who, socket, frames }
  }

  let markers = 0
  const isMarker = (word: string) => (event: WsEvent) => event.type === 'message.created' && event.message.body === word

  /** Sends a message to the general chat and waits until every socket has it: all that was sent before it has arrived too. */
  async function settle(): Promise<string> {
    const word = `итог ${(markers += 1)}`
    expect((await company.call('o', 'POST', '/api/chats/general/messages', { body: word })).statusCode).toBe(201)
    for (let waited = 0; !tabs.every((tab) => tab.frames.some(isMarker(word))); waited += 10) {
      if (waited > 5000) throw new Error('the closing message did not reach every socket')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return word
  }

  /** Runs `act`, then reads what every socket was sent for it, up to the message that closes the action. */
  async function hear(act: () => Promise<unknown>): Promise<Heard> {
    // What the test set up before (a task made for it) is still on its way to the sockets: wait for it, then forget it.
    await settle()
    for (const tab of tabs) tab.frames.length = 0
    await act()
    const word = await settle()
    return Object.fromEntries(
      tabs.map((tab) => [
        tab.name,
        // The bell is not a task event; what came after the closing message belongs to nothing.
        tab.frames.slice(0, tab.frames.findIndex(isMarker(word))).filter((event) => event.type !== 'notifications.changed'),
      ]),
    )
  }

  /** Each socket heard exactly what `expected` says for its name, and the rest heard nothing at all. */
  function expectHeard(heard: Heard, expected: Record<string, unknown[]>): void {
    for (const name of Object.keys(heard)) expect(heard[name], name).toEqual(expected[name] ?? [])
  }

  /** The same one event for the app of each of these people; what their old apps are sent is said apart, by the name `<login>-old`. */
  function toEach(people: Person[], event: unknown): Record<string, unknown[]> {
    return Object.fromEntries(people.map((who) => [who, [event]]))
  }

  const create = async (who: Person, responsible: Person, extra: object = {}) => {
    const response = await company.call(who, 'POST', '/api/tasks', {
      title: `Задача ${who}→${responsible}`,
      dueDate: '2099-11-20',
      responsibleId: company.ids[responsible],
      ...extra,
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }
  const details = async (who: Person, id: string) => {
    const response = await company.call(who, 'GET', `/api/tasks/${id}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<{ task: Task }>().task
  }
  const asTask = (task: Partial<Task>) => expect.objectContaining(task)

  async function taskChangesFor(people: Person[], ...taskIds: string[]) {
    return Object.fromEntries(await Promise.all(people.map(async (who) => {
      const changes = await Promise.all(taskIds.map(async (taskId) => ({
        type: 'task.changed', taskId, task: await details(who, taskId),
      })))
      return [who, changes] as const
    })))
  }

  describe('a change that moves nobody', () => {
    it('gives the new task to those who see it — the people on it and everyone above them — and nobody else', async () => {
      let task!: Task
      const heard = await hear(async () => void (task = await create('m1', 'e1')))
      // m1 and e1 take part; d1 and o are above them; adm sees every task. The rest of the company has no reason to know.
      expectHeard(heard, {
        ...toEach(['m1', 'e1', 'd1', 'o', 'adm'], { type: 'task.changed', taskId: task.id, task: asTask({ id: task.id, status: 'new' }) }),
        'm1-old': [{ type: 'task.changed', taskId: task.id }],
      })
      // Whoever was not told has not heard the id or the title in any form.
      expect(JSON.stringify([heard.d2, heard.z, heard.l2, heard.e2, heard.m2, heard.e3, heard['e3-old']])).not.toContain(task.id)
    })

    it('carries the task as the card has it, and the old app is told the id only', async () => {
      const task = await create('m1', 'e1')
      const heard = await hear(async () => {
        const edited = await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { title: 'Новое название' })
        expect(edited.statusCode, edited.body).toBe(200)
      })
      const now = await details('m1', task.id)
      expect(now.title).toBe('Новое название')
      expectHeard(heard, {
        ...(await taskChangesFor(['m1', 'e1', 'd1', 'o', 'adm'], task.id)),
        'm1-old': [{ type: 'task.changed', taskId: task.id }],
      })
      // The old app’s frame has nothing but the type and the id.
      expect(Object.keys(heard['m1-old']![0]!).sort()).toEqual(['taskId', 'type'])
    })

    it('says nothing about a task to someone who cannot see it, whatever happens to it', async () => {
      const task = await create('m1', 'e1')
      const heard = await hear(async () => {
        await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { description: 'Секретное описание' })
        await company.call('e1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress' })
        await company.call('m1', 'POST', `/api/tasks/${task.id}/checklist`, { text: 'Секретный пункт' })
      })
      for (const name of ['d2', 'z', 'l2', 'e2', 'm2', 'e3', 'e3-old']) {
        expect(heard[name], name).toEqual([])
      }
      expect(heard.e1!.length).toBeGreaterThan(0)
    })

    it('tells the lowered «Горит» task, which nobody touched, to its viewers', async () => {
      const hot = await create('m1', 'e2', { priority: 'hot' })
      let next!: Task
      const heard = await hear(async () => void (next = await create('m1', 'e2', { priority: 'hot', replaceHot: true })))
      const lowered = await details('m1', hot.id)
      expect(lowered.priority).toBe('high')
      expect(next.priority).toBe('hot')
      // The lowered task first, then the new one, to the same people: m1, e2, d1, o, adm.
      expectHeard(heard, {
        ...(await taskChangesFor(['m1', 'e2', 'd1', 'o', 'adm'], hot.id, next.id)),
        'm1-old': [
          { type: 'task.changed', taskId: hot.id },
          { type: 'task.changed', taskId: next.id },
        ],
      })
    })

    it('tells the lowered task when «Горит» is taken by an edit, not only by a new task', async () => {
      const hot = await create('m1', 'l2', { priority: 'hot' })
      const other = await create('m1', 'l2')
      const heard = await hear(async () => {
        const made = await company.call('m1', 'PATCH', `/api/tasks/${other.id}`, { priority: 'hot', replaceHot: true })
        expect(made.statusCode, made.body).toBe(200)
      })
      expect(heard.m1!.map((event) => (event as { taskId?: string }).taskId)).toEqual([hot.id, other.id])
      expect((heard.m1![0] as { task: Task }).task.priority).toBe('high')
    })

    it('does not tell anyone about a message in the chat of a task: the message itself is the news', async () => {
      const task = await create('m1', 'e1')
      let said!: string
      const heard = await hear(async () => {
        const sent = await company.call('e1', 'POST', `/api/chats/${task.id}/messages`, { body: 'Приступаю' })
        said = sent.json<{ id: string }>().id
      })
      for (const [name, events] of Object.entries(heard)) {
        expect(events.filter((event) => (event.type.startsWith('task.') && event.type !== 'task.attention.changed') || event.type === 'tasks.resync'), name).toEqual([])
        for (const event of events.filter((event) => event.type === 'task.attention.changed')) expect(event).toEqual({ type: 'task.attention.changed' })
      }
      expect(heard.m1!.filter((event) => event.type === 'message.created')).toMatchObject([{ message: { id: said } }])
      expect(heard.m1!.filter((event) => event.type === 'task.attention.changed')).toHaveLength(1)
    })

    it('tells the task with its new file count when a file is added or taken away', async () => {
      const task = await create('m1', 'e1')
      const actors = await loadActors(testDb.db, [company.ids.m1])
      const files = new AttachmentService(testDb.db, {} as FileStorage)
      let file!: AttachmentDto
      const added = await hear(async () => {
        file = await files.create(actors.get(company.ids.m1)!, task.id, { storageKey: `tasks/${task.id}/f1`, fileName: 'акт.pdf', sizeBytes: 10, mime: 'application/pdf' })
      })
      expectHeard(added, {
        ...toEach(['m1', 'e1', 'd1', 'o', 'adm'], { type: 'task.changed', taskId: task.id, task: asTask({ id: task.id, attachmentCount: 1 }) }),
        'm1-old': [{ type: 'task.changed', taskId: task.id }],
      })
      const removed = await hear(async () => void (await files.remove(actors.get(company.ids.m1)!, file.id)))
      expectHeard(removed, {
        ...toEach(['m1', 'e1', 'd1', 'o', 'adm'], { type: 'task.changed', taskId: task.id, task: asTask({ id: task.id, attachmentCount: 0 }) }),
        'm1-old': [{ type: 'task.changed', taskId: task.id }],
      })
    })

    it('publishes submission without counting an unaccepted child as done and preserves cancellation cascade events', async () => {
      const parent = await create('m1', 'e1')
      // A subtask makes e2 a participant of the family: whoever is told of that is checked in the next test.
      const sub = (await company.call('e1', 'POST', '/api/tasks', { title: 'Часть', dueDate: '2099-11-20', responsibleId: company.ids.e2, parentId: parent.id })).json<Task>()
      const done = await hear(async () => void (await company.call('e2', 'POST', `/api/tasks/${sub.id}/transition`, { to: 'done' })))
      const parentNow = await details('m1', parent.id)
      expect(parentNow.subtasks).toEqual({ done: 0, total: 1 })
      // The subtask is seen by e2 and e1, the people of the parent and everyone above; the parent by the same people.
      const subNow = await details('m1', sub.id)
      const expected = await taskChangesFor(['m1', 'e1', 'e2', 'd1', 'o', 'adm'], sub.id, parent.id)
      for (const [who, changes] of Object.entries(expected)) {
        expect(done[who]!.filter((event) => event.type !== 'task.attention.changed'), who).toEqual(changes)
      }
      for (const name of ['d2', 'z', 'l2', 'm2', 'e3']) expect(done[name], name).toEqual([])
      expect(subNow.status).toBe('review')
      const submission = (await company.call('e1', 'GET', `/api/tasks/${sub.id}`)).json<{ currentSubmission: { eventId: string } }>().currentSubmission
      expect((await company.call('e1', 'POST', `/api/tasks/${sub.id}/review`, { action: 'accept', submissionEventId: submission.eventId })).statusCode).toBe(200)
      expect((await details('m1', parent.id)).subtasks).toEqual({ done: 1, total: 1 })

      const second = (await company.call('e1', 'POST', '/api/tasks', { title: 'Ещё часть', dueDate: '2099-11-20', responsibleId: company.ids.e2, parentId: parent.id })).json<Task>()
      const together = await hear(async () => {
        const closed = await company.call('m1', 'POST', `/api/tasks/${parent.id}/transition`, { to: 'done', cancelled: true, comment: 'Не требуется' })
        expect(closed.statusCode, closed.body).toBe(200)
      })
      expect(together.e2!.map((event) => (event as { taskId: string }).taskId).sort()).toEqual([parent.id, second.id].sort())
      expect((together.e2!.find((event) => (event as { taskId: string }).taskId === second.id) as { task: Task }).task.status).toBe('done')
      expect((together.m1!.find((event) => (event as { taskId: string }).taskId === parent.id) as { task: Task }).task.status).toBe('done')
    })
  })

  describe('a change in who takes part', () => {
    it('refreshes current and added viewers once for a batch, and sends nothing for a repeat', async () => {
      const task = await create('m1', 'e1', { visibility: 'private' })
      const append = async () => {
        const response = await company.call('m1', 'POST', `/api/tasks/${task.id}/responsibles`, {
          responsibleIds: [company.ids.e2, company.ids.e3],
        })
        expect(response.statusCode, response.body).toBe(200)
      }
      const heard = await hear(append)
      expectHeard(heard, {
        ...toEach(['m1', 'e1', 'e2', 'd1', 'o', 'adm', 'e3', 'm2', 'd2'], { type: 'tasks.resync' }),
        'm1-old': [{ type: 'directory.changed' }],
        'e3-old': [{ type: 'directory.changed' }],
      })
      expectHeard(await hear(append), {})
    })

    it('a new responsible: those who saw the task and those who see it now are told to load the list again, and not told the task', async () => {
      const task = await create('m1', 'e1')
      const heard = await hear(async () => {
        const moved = await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { responsibleId: company.ids.e3 })
        expect(moved.statusCode, moved.body).toBe(200)
      })
      // Before: m1, e1, d1, o, adm. Now: m1, e3, m2, d2, d1, o, adm. e1 and the people above e3 are in different branches.
      const resync = { type: 'tasks.resync' }
      expectHeard(heard, {
        ...toEach(['m1', 'e1', 'd1', 'o', 'adm', 'e3', 'm2', 'd2'], resync),
        // The old app loads the list on `directory.changed` as it did on `task.changed`.
        'm1-old': [{ type: 'directory.changed' }],
        'e3-old': [{ type: 'directory.changed' }],
      })
      // The ones who are not told: e2, l2, z. Nothing in the frames tells a task.
      expect(JSON.stringify(heard)).not.toContain(task.id)
    })

    it('coexecutors: whoever comes into view and whoever leaves it are told to load the list again', async () => {
      const task = await create('m1', 'e1')
      const added = await hear(async () => {
        const set = await company.call('m1', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [company.ids.e2] })
        expect(set.statusCode, set.body).toBe(200)
      })
      expectHeard(added, { ...toEach(['m1', 'e1', 'd1', 'o', 'adm', 'e2'], { type: 'tasks.resync' }), 'm1-old': [{ type: 'directory.changed' }] })

      const removed = await hear(async () => void (await company.call('m1', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [] })))
      expectHeard(removed, { ...toEach(['m1', 'e1', 'd1', 'o', 'adm', 'e2'], { type: 'tasks.resync' }), 'm1-old': [{ type: 'directory.changed' }] })
    })

    it('a new subtask: everyone who sees the parent is told to load the list again, since the parent has new participants', async () => {
      const parent = await create('m1', 'e1')
      const heard = await hear(async () => {
        const made = await company.call('e1', 'POST', '/api/tasks', { title: 'Часть', dueDate: '2099-11-20', responsibleId: company.ids.e3, parentId: parent.id })
        expect(made.statusCode, made.body).toBe(201)
      })
      // e3 is on the subtask, so e3 sees the parent now, and so do m2 and d2 above e3.
      expectHeard(heard, {
        ...toEach(['m1', 'e1', 'd1', 'o', 'adm', 'e3', 'm2', 'd2'], { type: 'tasks.resync' }),
        'm1-old': [{ type: 'directory.changed' }],
        'e3-old': [{ type: 'directory.changed' }],
      })
    })

    it('a task with subtasks made at once is a new family: each is given to the people who see it, nobody is asked to reload', async () => {
      let made!: { task: Task }
      const heard = await hear(async () => {
        const response = await company.call('m1', 'POST', '/api/tasks', {
          title: 'Составная',
          dueDate: '2099-11-20',
          responsibleId: company.ids.e1,
          subtasks: [{ title: 'Часть один', responsibleId: company.ids.e2, dueDate: '2099-11-20' }],
        })
        expect(response.statusCode, response.body).toBe(201)
        made = { task: response.json<Task>() }
      })
      for (const events of Object.values(heard)) expect(events.map((event) => event.type)).not.toContain('tasks.resync')
      const parentEvent = heard.e1!.find((event) => event.type === 'task.changed' && event.taskId === made.task.id)
      expect(parentEvent).toBeDefined()
      // The count of the subtasks is right in the event: the parent was read after its subtasks were in.
      expect((parentEvent as { task: Task }).task.subtasks.total).toBe(1)
    })
  })

  describe('a task that someone no longer sees', () => {
    it('is taken off their list with its id, and the viewers get the task', async () => {
      const task = await create('m1', 'e1')
      const actors = await loadActors(testDb.db, [company.ids.e3])
      expect(actors.size).toBe(1)
      // e3 is told as one who saw the task before the change and sees it no longer.
      const heard = await hear(async () => void (await publishTaskChanged(testDb.db, task.id, { viewers: [company.ids.m1, company.ids.e3] })))
      const now = await details('m1', task.id)
      expect(heard['e3'], 'a new app').toEqual([{ type: 'task.removed', taskId: task.id }])
      expect(Object.keys(heard['e3']![0]!).sort(), 'the id and nothing else').toEqual(['taskId', 'type'])
      expect(heard['e3-old'], 'an old app reloads on the event it knows').toEqual([{ type: 'task.changed', taskId: task.id }])
      expect(heard['m1']).toEqual([{ type: 'task.changed', taskId: task.id, task: now }])
      expect(heard['d2'], 'someone who never saw it').toEqual([])
    })

    it('is told as gone to those who saw it before when it is not there at all', async () => {
      const gone = '00000000-0000-4000-8000-000000000000'
      const heard = await hear(async () => void (await publishTaskChanged(testDb.db, gone, { viewers: [company.ids.e1] })))
      expect(heard.e1).toEqual([{ type: 'task.removed', taskId: gone }])
      expect(Object.entries(heard).filter(([name, events]) => name !== 'e1' && events.length > 0)).toEqual([])
    })
  })

  describe('a live event that cannot be sent', () => {
    const unsent = () => lines.filter((line) => line.msg === 'live update not sent')

    it('leaves a warning in the log with the task and no address, and the change still stands', async () => {
      const task = await create('m1', 'e1')
      const before = unsent().length
      // The first read of who is connected belongs to the change itself (who saw the task before); the announcement after the commit fails.
      const real = liveHub.connected.bind(liveHub)
      let reads = 0
      vi.spyOn(liveHub, 'connected').mockImplementation(() => {
        reads += 1
        if (reads > 1) throw new Error('connection pool busy')
        return real()
      })
      const edited = await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { title: 'Всё равно сохранилось' })
      expect(edited.statusCode, edited.body).toBe(200)
      vi.restoreAllMocks()
      expect((await details('m1', task.id)).title).toBe('Всё равно сохранилось')
      const found = unsent().slice(before)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ level: 40, taskId: task.id, err: { message: 'connection pool busy' } })
      expect(JSON.stringify(found[0])).not.toMatch(/"(url|req|headers)"|\/api\//)
    })

    it('tells the log of a file as well, which is saved all the same', async () => {
      const task = await create('m1', 'e1')
      const actors = await loadActors(testDb.db, [company.ids.m1])
      const warned: { error: unknown; message: string }[] = []
      const files = new AttachmentService(testDb.db, {} as FileStorage, undefined, (error, message) => warned.push({ error, message }))
      vi.spyOn(liveHub, 'connected').mockImplementation(() => {
        throw new Error('connection pool busy')
      })
      const file = await files.create(actors.get(company.ids.m1)!, task.id, { storageKey: `tasks/${task.id}/f2`, fileName: 'смета.pdf', sizeBytes: 10, mime: 'application/pdf' })
      vi.restoreAllMocks()
      expect(file.fileName).toBe('смета.pdf')
      expect(warned).toHaveLength(1)
      expect(warned[0]!.message).toBe('live update not sent')
      expect((warned[0]!.error as Error).message).toBe('connection pool busy')
    })
  })
})
