import { eq } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { tasks } from '../../db/schema'
import { text, TOMORROW, useMcp, type ToolResult } from '../../mcp/test-helpers'
import { PEOPLE, type Person } from '../../test/company'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { loadDirectory } from '../org/org'
import { loadActors } from '../rights/actor'
import { doneWindowStart, keepWindow } from './archive'
import { TaskService } from './service'

/**
 * The window of the list («Долг» 16): GET /api/workspace gives the open tasks and those done in the last 30 days, each family whole;
 * the older ones come from the archive, the search and links (archive.test.ts). The AI assistants read the same service without
 * the window, so they still see every task.
 */

const DAY = 86_400_000
const at = (iso: string) => new Date(iso)

let counter = 0
const task = (over: Partial<Task>): Task => {
  counter += 1
  return {
    id: `t${counter}`,
    parentId: null,
    title: `Задача ${counter}`,
    description: '',
    authorId: 'a',
    responsibleId: 'b',
    divisionScope: 'unspecified',
    divisionId: null,
    coexecutorIds: [],
    observerIds: [],
    status: 'new',
    priority: 'medium',
    dueDate: '2099-01-02',
    dueTime: null,
    startDate: null,
    requiresDocument: false,
    requireResultComment: false,
    resultComment: null,
    lastSubmittedAt: null,
    cancelled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    completedAt: null,
    seenAt: null,
    startedAt: null,
    declinedAt: null,
    declineComment: null,
    attachmentCount: 0,
    checklist: { done: 0, total: 0 },
    subtasks: { done: 0, total: 0 },
    commentCount: 0,
    ...over,
  }
}
const done = (over: Partial<Task>, completedAt: string) => task({ ...over, status: 'done', completedAt })

describe('where the window starts', () => {
  it('is the Moscow midnight of the 30th day back, today counted: the span of «в срок за 30 дней»', () => {
    // 15:00 in Moscow on 4 November: the 30 days are 6 October .. 4 November.
    expect(doneWindowStart(at('2026-11-04T12:00:00Z')).toISOString()).toBe('2026-10-05T21:00:00.000Z')
    // The Moscow date changes at 21:00 UTC, and so does the start.
    expect(doneWindowStart(at('2026-11-04T20:59:59Z')).toISOString()).toBe('2026-10-05T21:00:00.000Z')
    expect(doneWindowStart(at('2026-11-04T21:00:00Z')).toISOString()).toBe('2026-10-06T21:00:00.000Z')
    // Across a month and a year.
    expect(doneWindowStart(at('2027-01-10T09:00:00Z')).toISOString()).toBe('2026-12-11T21:00:00.000Z')
  })
})

describe('which tasks the window keeps', () => {
  const since = at('2026-10-06T00:00:00+03:00')
  const recent = '2026-10-20T10:00:00.000Z'
  const old = '2026-08-01T10:00:00.000Z'
  const ids = (list: Task[]) => list.map((t) => t.id)

  it('keeps open tasks of any age and tasks done since the start; drops older done ones', () => {
    const open = task({ id: 'open', createdAt: '2025-01-01T00:00:00.000Z' })
    const working = task({ id: 'wip', status: 'in_progress' })
    const recentlyDone = done({ id: 'recent' }, recent)
    const longDone = done({ id: 'long' }, old)
    expect(ids(keepWindow([longDone, open, recentlyDone, working], since))).toEqual(['open', 'recent', 'wip'])
  })

  it('counts the start itself in, a moment before it out', () => {
    const exactly = done({ id: 'exactly' }, since.toISOString())
    const before = done({ id: 'before' }, new Date(since.getTime() - 1).toISOString())
    expect(ids(keepWindow([exactly, before], since))).toEqual(['exactly'])
  })

  it('keeps every subtask of a task that stays, long done ones too', () => {
    const parent = task({ id: 'p' })
    const oldSub = done({ id: 'old-sub', parentId: 'p' }, old)
    const recentParent = done({ id: 'rp' }, recent)
    const oldSubOfRecent = done({ id: 'old-sub-2', parentId: 'rp' }, old)
    expect(ids(keepWindow([parent, oldSub, recentParent, oldSubOfRecent], since))).toEqual(['p', 'old-sub', 'rp', 'old-sub-2'])
  })

  it('keeps the parent of a subtask that stays, with its other subtasks: an open subtask of a long closed task', () => {
    const parent = done({ id: 'p' }, old)
    const openSub = task({ id: 'open-sub', parentId: 'p' })
    const oldSub = done({ id: 'old-sub', parentId: 'p' }, old)
    const recentSub = done({ id: 'recent-sub', parentId: 'p' }, recent)
    expect(ids(keepWindow([parent, openSub, oldSub], since))).toEqual(['p', 'open-sub', 'old-sub'])
    expect(ids(keepWindow([parent, oldSub, recentSub], since))).toEqual(['p', 'old-sub', 'recent-sub'])
  })

  it('drops a family none of whose members stays', () => {
    const parent = done({ id: 'p' }, old)
    const sub = done({ id: 'sub', parentId: 'p' }, old)
    const open = task({ id: 'other' })
    expect(ids(keepWindow([parent, sub, open], since))).toEqual(['other'])
  })

  it('judges a family by the members it is given: an open subtask the viewer does not see keeps nothing for them', () => {
    const parent = done({ id: 'p' }, old)
    const sibling = done({ id: 'sibling', parentId: 'p' }, old)
    expect(ids(keepWindow([parent, sibling], since))).toEqual([])
  })

  it('keeps a subtask whose parent is not among the tasks on its own, and does not make the parent up', () => {
    const orphan = task({ id: 'orphan', parentId: 'hidden' })
    const oldOrphan = done({ id: 'old-orphan', parentId: 'other-hidden' }, old)
    expect(ids(keepWindow([orphan, oldOrphan], since))).toEqual(['orphan'])
  })

  it('keeps the order it was given', () => {
    const list = [task({ id: 'c' }), done({ id: 'b' }, recent), task({ id: 'a' })]
    expect(ids(keepWindow(list, since))).toEqual(['c', 'b', 'a'])
  })

  it('keeps a done task without a completion time (it cannot be told old, and the archive does not list it)', () => {
    const odd = task({ id: 'odd', status: 'done', completedAt: null })
    expect(ids(keepWindow([odd], since))).toEqual(['odd'])
  })
})

describe.skipIf(!TEST_DATABASE_URL)('GET /api/workspace is a window, the AI assistants read everything', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const id = (who: Person) => mcp.company.ids[who]
  const db = () => mcp.testDb.db
  const call = (...args: Parameters<typeof mcp.company.call>) => mcp.company.call(...args)

  /** A task (a subtask with `parentId`) through the web API, by the owner, who may give a task to anyone. */
  async function make(title: string, responsible: Person, extra: Record<string, unknown> = {}): Promise<Task> {
    const response = await call('o', 'POST', '/api/tasks', { title, dueDate: TOMORROW, responsibleId: id(responsible), ...extra })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }
  /** Straight into the table: the web API would not let a task done a hundred days ago be made. */
  const finish = (t: Task, daysAgo: number) =>
    db().update(tasks).set({ status: 'done', completedAt: new Date(Date.now() - daysAgo * DAY) }).where(eq(tasks.id, t.id))

  async function workspace(who: Person, query = ''): Promise<WorkspaceDto> {
    const response = await call(who, 'GET', `/api/workspace${query}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<WorkspaceDto>()
  }
  const titles = (ws: WorkspaceDto) => ws.tasks.map((t) => t.title).sort()

  /** Observe the checked-out clients too: a directory snapshot executes inside a transaction. */
  async function queriesDuring(run: () => Promise<unknown>): Promise<{ sql: string; params: unknown[] }[]> {
    const queries: { sql: string; params: unknown[] }[] = []
    const pool = mcp.testDb.pool
    const originals = new Map<PoolClient, PoolClient['query']>()
    const acquire = (client: PoolClient) => {
      if (originals.has(client)) return
      const original = client.query
      originals.set(client, original)
      client.query = ((...args: unknown[]) => {
        const config = args[0]
        queries.push({ sql: typeof config === 'string' ? config : (config as { text: string }).text,
          params: Array.isArray(args[1]) ? args[1] : [] })
        // Forward callback/Promise overloads and preserve the pg client's receiver.
        return Reflect.apply(original, client, args)
      }) as PoolClient['query']
    }
    pool.on('acquire', acquire)
    try {
      await run()
    } finally {
      pool.off('acquire', acquire)
      for (const [client, original] of originals) client.query = original
    }
    return queries
  }

  // One family of each kind, made by the owner. «Старая» is done 100 days ago, «свежая» 10 days ago.
  const made: Record<string, Task> = {}
  beforeAll(async () => {
    made.open = await make('окно: открытая', 'e1')
    made.recent = await make('окно: свежая', 'e1')
    made.old = await make('окно: старая', 'e1')
    // An open task with an old done subtask: both stay.
    made.a = await make('окно: A открытая', 'e1')
    made.aSub = await make('окно: A старая подзадача', 'e2', { parentId: made.a.id })
    // An old done task with an open subtask and an old done one: the whole family stays.
    made.b = await make('окно: B старая', 'e1')
    made.bOpen = await make('окно: B открытая подзадача', 'e2', { parentId: made.b.id })
    made.bOld = await make('окно: B старая подзадача', 'e3', { parentId: made.b.id })
    // An old done task whose subtask is old too: the family goes.
    made.c = await make('окно: C старая', 'e1')
    made.cSub = await make('окно: C старая подзадача', 'e2', { parentId: made.c.id })
    // Done 5 days ago with an old done subtask: both stay.
    made.d = await make('окно: D свежая', 'e1')
    made.dSub = await make('окно: D старая подзадача', 'e2', { parentId: made.d.id })
    // Seen differently by the viewers: e2 works on the old subtask, e3 on the open one.
    made.e = await make('окно: E старая', 'e1')
    made.eOld = await make('окно: E старая подзадача', 'e2', { parentId: made.e.id })
    made.eOpen = await make('окно: E открытая подзадача', 'e3', { parentId: made.e.id })

    await finish(made.recent, 10)
    await finish(made.old, 100)
    await finish(made.aSub, 90)
    await finish(made.b, 80)
    await finish(made.bOld, 80)
    await finish(made.c, 70)
    await finish(made.cSub, 70)
    await finish(made.d, 5)
    await finish(made.dSub, 60)
    await finish(made.e, 50)
    await finish(made.eOld, 50)
  }, 60_000)

  it('gives the owner the open tasks, those done in the window and every family with a member in it', async () => {
    const ws = await workspace('o')
    expect(titles(ws)).toEqual(
      [
        'окно: открытая',
        'окно: свежая',
        'окно: A открытая',
        'окно: A старая подзадача',
        'окно: B старая',
        'окно: B открытая подзадача',
        'окно: B старая подзадача',
        'окно: D свежая',
        'окно: D старая подзадача',
        'окно: E старая',
        'окно: E открытая подзадача',
        'окно: E старая подзадача',
      ].sort(),
    )
  })

  it('is, for each of them, exactly the whole list cut by the rule: reading only the families the window may keep changes nothing', async () => {
    const service = new TaskService(db())
    const since = doneWindowStart(new Date())
    for (const who of PEOPLE.filter((person) => person !== 'x')) {
      const actor = (await loadActors(db(), [id(who)])).get(id(who))!
      const whole = (await service.workspace(actor)).tasks
      const cut = keepWindow(whole, since).map((t) => t.id)
      expect((await service.workspace(actor, since)).tasks.map((t) => t.id), who).toEqual(cut)
    }
  })

  it('tells where the window starts, and the route takes no parameter for it', async () => {
    const before = doneWindowStart(new Date()).toISOString()
    const ws = await workspace('o')
    const after = doneWindowStart(new Date()).toISOString()
    expect([before, after]).toContain(ws.doneSince)
    // The service worker caches this address only without a search: a parameter must change nothing.
    expect(titles(await workspace('o', '?doneSince=2000-01-01T00:00:00Z&all=1'))).toEqual(titles(ws))
  })

  it('judges each viewer by the tasks they see: e2 has the old family of E, e3 the open subtask with its parent', async () => {
    // e2 sees the parent E (through its subtask) and its own old subtask, both long done: nothing of E is in the window.
    expect(titles(await workspace('e2')).filter((t) => t.startsWith('окно: E'))).toEqual([])
    // e3 sees the open subtask and the parent it hangs on, but not the other subtask.
    expect(titles(await workspace('e3')).filter((t) => t.startsWith('окно: E'))).toEqual(['окно: E открытая подзадача', 'окно: E старая'])
  })

  it('counts the numbers of the tasks that are left, the same as the other routes do', async () => {
    expect((await call('o', 'POST', `/api/tasks/${made.a!.id}/checklist`, { text: 'Пункт' })).statusCode).toBe(201)
    expect((await call('o', 'POST', `/api/chats/${made.a!.id}/messages`, { body: 'Комментарий' })).statusCode).toBe(201)
    const ws = await workspace('o')
    const a = ws.tasks.find((t) => t.id === made.a!.id)!
    expect(a).toMatchObject({ subtasks: { done: 1, total: 1 }, checklist: { done: 0, total: 1 }, commentCount: 1 })
    // The same tasks from by-ids, which reads the whole of loadTasks: equal down to the last field.
    const ids = ws.tasks.map((t) => t.id)
    const byIds = (await call('o', 'POST', '/api/tasks/by-ids', { ids })).json<{ tasks: Task[] }>().tasks
    const byId = new Map(byIds.map((t) => [t.id, t]))
    for (const t of ws.tasks) expect(t).toEqual(byId.get(t.id))
  })

  it('keeps the window contract and includes the company structure directory', async () => {
    const ws = await workspace('o')
    expect(Object.keys(ws).sort()).toEqual(['divisions', 'doneSince', 'me', 'offices', 'positions', 'tasks', 'units', 'users'])
    expect(Object.keys(ws.tasks[0]!)).toEqual(Object.keys(made.open!))
  })

  it('reads, in the first phase, only the families the window may keep: the rows of the whole history stay in the database', async () => {
    let ws: WorkspaceDto | undefined
    const queries = await queriesDuring(async () => {
      ws = await workspace('o')
    })
    const rows = queries.filter((q) => /from "tasks"/.test(q.sql) && /order by "tasks"."created_at"/.test(q.sql))
    expect(rows).toHaveLength(1)
    // The families with a member that is open or done since the start of the window: «done» and that start are its parameters.
    expect(rows[0]!.sql).toContain('where coalesce("tasks"."parent_id", "tasks"."id") in ((select coalesce("parent_id", "id") from "tasks" "f" where')
    expect(rows[0]!.params).toEqual(['done', ws!.doneSince])
  })

  it('reads the counters of the tasks that are left only', async () => {
    let ws: WorkspaceDto | undefined
    const queries = await queriesDuring(async () => {
      ws = await workspace('o')
    })
    const everything = await db().$count(tasks)
    expect(ws!.tasks.length).toBeLessThan(everything)
    // The four grouped counts (subtasks, checklist, files, comments), each asked for the kept tasks and no others.
    const counters = queries.filter((q) => /count\(\*\)/.test(q.sql) && /group by/.test(q.sql))
    expect(counters).toHaveLength(4)
    for (const q of counters) expect(q.params, q.sql).toHaveLength(ws!.tasks.length)
  })

  it('leaves the AI assistants with every task, the old ones too', async () => {
    const result: ToolResult = await mcp.tool('o', 'list_tasks', { query: 'окно', limit: 100 })
    expect(result.isError, text(result)).toBeUndefined()
    const seen = (result.structuredContent!.tasks as { title: string }[]).map((t) => t.title)
    expect(seen).toHaveLength(Object.keys(made).length)
    expect(seen).toEqual(expect.arrayContaining(['окно: старая', 'окно: C старая', 'окно: C старая подзадача']))
    const closed = await mcp.tool('o', 'list_tasks', { query: 'окно', status: 'done', limit: 100 })
    expect((closed.structuredContent!.tasks as { title: string }[]).map((t) => t.title)).toContain('окно: старая')
    // The web list of the same person has not got them.
    expect(titles(await workspace('o'))).not.toContain('окно: старая')
  })

  describe('the directory', () => {
    const KEYS = [
      'avatarVersion',
      'disabled',
      'divisionIds',
      'divisionScope',
      'email',
      'firstName',
      'headedUnitIds',
      'id',
      'isAdmin',
      'jobTitle',
      'lastLoginAt',
      'lastName',
      'login',
      'managerId',
      'officeId',
      'phone',
      'positionId',
      'role',
      'unitId',
      'workSchedule',
    ]

    it('is made of what a UserDto has, and the query asks for nothing else of a users row', async () => {
      let directory: Awaited<ReturnType<typeof loadDirectory>> | undefined
      const queries = await queriesDuring(async () => {
        directory = await loadDirectory(db())
      })
      const ask = queries.find((q) => /from "users"/.test(q.sql))!.sql
      expect(ask).toContain('"login"')
      for (const secret of ['password_hash', 'totp_secret_enc', 'totp_enabled', 'totp_last_step', 'admin_rights', 'birth_date', 'created_at', 'updated_at']) {
        // Quoted: «avatar_updated_at» is a column of the UserDto, «updated_at» is not.
        expect(ask, secret).not.toContain(`"${secret}"`)
      }
      for (const user of directory!.users as UserDto[]) expect(Object.keys(user).sort()).toEqual(KEYS)
    })
  })
})
