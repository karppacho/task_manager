import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { notifications, taskAdditionalResponsibles, taskCoexecutors, taskEvents, tasks, units } from '../db/schema'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('ChatGPT MCP create_task with multiple responsibles', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp.chatgpt
  const db = () => mcp.testDb.db
  const tasksNamed = (title: string) => db().select().from(tasks).where(eq(tasks.title, title))

  function success(result: ToolResult) {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }

  const team: Person[] = ['d2', 'm1', 'e2', 'd1', 'm2', 'e1']
  const names = team.map(person => `${person.toUpperCase()} Тестов`)

  it.each(['legacy', 'private'] as const)('creates one %s card for the six named responsibles', async visibility => {
    const title = `One card for six (${visibility})`
    const args = {
      title,
      responsible: names[0],
      responsibles: names,
      due_date: TOMORROW,
      request_id: `team-of-six-${visibility}`,
      ...(visibility === 'private' ? { visibility } : {}),
    }
    const result = await tool('o', 'create_task', args)
    const created = success(result).task
    for (const name of names) expect(text(result).split('\n')[0]).toContain(name)
    const expectedTeam = {
      visibility,
      responsible: names[0],
      responsibles: expect.arrayContaining(names),
      coexecutors: [],
    }
    expect(created).toMatchObject(expectedTeam)
    expect(created.responsibles).toHaveLength(names.length)

    // An indirect report on the team can read the same card as a responsible.
    const read = success(await tool('e1', 'get_task', { task_id: created.id })).task
    expect(read).toMatchObject({ ...expectedTeam, id: created.id })
    expect(read.responsibles).toHaveLength(names.length)

    const replay = success(await tool('o', 'create_task', args))
    expect(replay).toMatchObject({ repeated: true, task: { ...expectedTeam, id: created.id } })

    const rows = await tasksNamed(title)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: created.id, responsibleId: mcp.company.ids.d2, visibility })
    const extra = await db().select().from(taskAdditionalResponsibles).where(eq(taskAdditionalResponsibles.taskId, created.id))
    expect(extra.map(row => row.userId).sort()).toEqual(team.slice(1).map(person => mcp.company.ids[person]).sort())
    expect(await db().select().from(taskCoexecutors).where(eq(taskCoexecutors.taskId, created.id))).toEqual([])
    const events = await db().select().from(taskEvents).where(eq(taskEvents.taskId, created.id))
    const memberIds = team.map(person => mcp.company.ids[person]).sort()
    expect(events).toMatchObject([{ type: 'task_created', payload: { responsibleIds: expect.arrayContaining(memberIds) } }])
    const notices = await db().select().from(notifications).where(eq(notifications.taskId, created.id))
    expect(notices.filter(n => n.event === 'assigned').map(n => n.userId).sort()).toEqual(memberIds)
    if (visibility === 'private') {
      expect((await tool('e3', 'get_task', { task_id: created.id })).structuredContent?.category).toBe('not_found')
    }
  })

  it.each([false, true])('preserves one responsible and separate coexecutors (explicit list: %s)', async explicit => {
    const created = success(await tool('m1', 'create_task', {
      title: 'One responsible with a coexecutor',
      responsible: 'e1',
      ...(explicit ? { responsibles: ['E1 Тестов'] } : {}),
      coexecutors: ['e1', 'e2'],
      due_date: TOMORROW,
    })).task
    expect(created).toMatchObject({
      visibility: 'legacy',
      responsible: 'E1 Тестов',
      responsibles: ['E1 Тестов'],
      coexecutors: ['E2 Тестов'],
    })
  })

  it.each([
    { title: 'Forbidden extra responsible', responsibles: ['E1 Тестов', 'D1 Тестов'], code: 'not_allowed_person' },
    { title: 'Extra responsible as coexecutor', responsibles: ['E1 Тестов', 'E2 Тестов'], coexecutors: ['e2'], code: 'validation', message: /соисполнител/i },
    { title: 'Primary not first', responsibles: ['E2 Тестов', 'E1 Тестов'], code: 'validation' },
    { title: 'Repeated responsible', responsibles: ['E1 Тестов', 'E2 Тестов', 'E2 Тестов'], code: 'validation' },
  ])('refuses $title before saving a card', async ({ code, message, ...input }) => {
    const refused = await tool('m1', 'create_task', {
      ...input, responsible: 'e1', visibility: 'private', due_date: TOMORROW,
    })
    expect(refused.isError, text(refused)).toBe(true)
    expect(refused.structuredContent).toMatchObject({ code, ...(message && { message }) })
    expect(await tasksNamed(input.title)).toEqual([])
  })

  it('does not relax the direct-report rule for an open task', async () => {
    const audience = 'Open task audience for ChatGPT'
    await db().insert(units).values({ name: audience })
    const title = 'Open task with an indirect report'
    const refused = await tool('o', 'create_task', {
      title,
      responsible: 'd1',
      responsibles: ['D1 Тестов', 'E1 Тестов'],
      visibility: 'open',
      audience_units: [audience],
      due_date: TOMORROW,
    })
    expect(refused.isError, text(refused)).toBe(true)
    expect(refused.structuredContent).toMatchObject({ code: 'forbidden' })
    expect(await tasksNamed(title)).toEqual([])
  })

  it('resolves self, logins and names for both levels and reports an ambiguous subtask member', async () => {
    const title = 'Assignments at both levels'
    const args = { title, responsible: 'я', responsibles: ['я', 'e1'], due_date: TOMORROW, visibility: 'private' }
    const sub = { title: 'Team subtask', responsible: 'e2', due_date: TOMORROW }
    const bad = await tool('m1', 'create_task', { ...args, subtasks: [{ ...sub, responsibles: ['e2', 'Тестов'] }] })
    expect(bad.structuredContent).toMatchObject({ code: 'ambiguous_person', field: 'subtasks[0].responsibles[1]' })
    expect(await tasksNamed(title)).toEqual([])
    const made = success(await tool('m1', 'create_task', {
      ...args, subtasks: [{ ...sub, responsibles: ['Тестов E2', 'e3'] }],
    }))
    expect(made.task.responsibles).toEqual(['M1 Тестов', 'E1 Тестов'])
    expect(made.subtasks).toMatchObject([{ visibility: 'private', parent_id: made.task.id, responsibles: ['E2 Тестов', 'E3 Тестов'] }])
  })

  it('enforces assignment rights inside the service even without MCP and rolls back a whole family', async () => {
    const { ids, call } = mcp.company
    const title = 'No partial family'
    const row = { title, responsibleId: ids.e1, dueDate: TOMORROW, visibility: 'private' }
    for (const blocked of [ids.d1, ids.x]) {
      const badTeam = { ...row, responsibleIds: [ids.e1, blocked] }
      expect((await call('m1', 'POST', '/api/tasks', badTeam)).statusCode).toBe(403)
      const family = await call('m1', 'POST', '/api/tasks', { ...row, subtasks: [row, badTeam] })
      expect(family.statusCode).toBe(403)
      expect(family.json().message).toContain('Подзадача 2')
      expect(await tasksNamed(title)).toEqual([])
    }
  })

  it('checks authority over the entire hot team, not just its primary responsible', async () => {
    const args = { responsible: 'm1', due_date: TOMORROW, priority: 'hot' }
    const shared = success(await tool('o', 'create_task', {
      ...args, title: 'Two departments', responsibles: ['m1', 'm2'],
    })).task
    const other = { ...args, title: 'Only manages one' }
    const refused = await tool('d1', 'create_task', other)
    expect(refused.structuredContent).toMatchObject({ code: 'hot_limit', details: { can_replace: false } })
    expect((await tool('d1', 'create_task', { ...other, replace_hot: true })).structuredContent?.category).toBe('forbidden')
    expect(await tasksNamed(other.title)).toEqual([])
    expect(success(await tool('o', 'get_task', { task_id: shared.id })).task.priority).toBe('hot')
  })

  it('never discloses a private hot title through an incoming request on a secondary slot', async () => {
    const secret = 'Private conflict in another department'
    const due = { due_date: TOMORROW, priority: 'hot' }
    const holder = success(await tool('m2', 'create_task', { title: secret, responsible: 'e3', visibility: 'private', ...due })).task
    const args = { title: 'Cross-team request', responsible: 'l2', responsibles: ['l2', 'e3'], ...due }
    const response = await tool('m1', 'create_task', { ...args, ask_hot: true })
    const made = success(response)
    expect(made.task.priority).toBe('high')
    expect(made.hot_request).toMatchObject({ holder_task_id: holder.id })
    expect(JSON.stringify(response)).not.toContain(secret)
    for (const name of ['get_task', 'get_history']) {
      const read = await tool('m1', name, { task_id: made.task.id })
      success(read)
      expect(JSON.stringify(read)).not.toContain(secret)
    }
    expect(success(await tool('m2', 'get_task', { task_id: holder.id })).task.title).toBe(secret)
  })

  it('still accepts the open-task form confirmation for one hot conflict', async () => {
    const { ids, call } = mcp.company
    const [unit] = await db().insert(units).values({ name: 'Open hot team' }).returning({ id: units.id })
    const holder = success(await tool('o', 'create_task', {
      title: 'Hot for the second director', responsible: 'd2', priority: 'hot', due_date: TOMORROW,
    })).task
    const form = {
      title: 'Open team hot', responsibleId: ids.d1, responsibleIds: [ids.d1, ids.d2],
      dueDate: TOMORROW, priority: 'hot', visibility: 'open', audienceUnitIds: [unit!.id],
    }
    const conflict = await call('o', 'POST', '/api/tasks', form)
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: holder.id })
    const created = await call('o', 'POST', '/api/tasks', { ...form, replaceHot: true })
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json()).toMatchObject({ priority: 'hot', visibility: 'open', responsibleIds: form.responsibleIds })
    expect(success(await tool('o', 'get_task', { task_id: holder.id })).task.priority).toBe('high')
  })

  it('checks secondary hot slots and never replaces two distinct tasks with one confirmation', async () => {
    const priority = { priority: 'hot', due_date: TOMORROW }
    const hot = async (responsible: string) => success(await tool('m1', 'create_task', {
      title: 'Hot ' + responsible, responsible, ...priority,
    })).task.id
    const second = await hot('e2')
    const args = { title: 'Team hot', responsible: 'e1', responsibles: ['E1 Тестов', 'E2 Тестов'], ...priority }
    const collision = await tool('m1', 'create_task', args)
    expect(collision.structuredContent).toMatchObject({ code: 'hot_limit', details: { conflicting_task_id: second } })
    expect(text(collision)).toContain('E2 Тестов')
    const first = await hot('e1')
    const refused = await tool('m1', 'create_task', { ...args, replace_hot: true, replace_hot_task_id: second })
    expect(refused.structuredContent).toMatchObject({ category: 'conflict' })
    expect(text(refused)).not.toContain('по одному')
    expect(await tasksNamed(args.title)).toEqual([])
    for (const task_id of [first, second]) {
      expect(success(await tool('m1', 'get_task', { task_id })).task.priority).toBe('hot')
    }
    success(await tool('m1', 'update_task', { task_id: first, priority: 'high' }))
    const stale = await tool('m1', 'create_task', { ...args, replace_hot: true, replace_hot_task_id: first })
    expect(stale.structuredContent).toMatchObject({ code: 'hot_limit', details: { conflicting_task_id: second } })
    expect(success(await tool('m1', 'get_task', { task_id: second })).task.priority).toBe('hot')
    expect(await tasksNamed(args.title)).toEqual([])
    const confirmed = await tool('m1', 'create_task', { ...args, replace_hot: true, replace_hot_task_id: second })
    expect(text(confirmed)).toContain('Горящая задача «Hot e2» теперь «Высокий»')
    const replaced = success(confirmed)
    expect(replaced.task).toMatchObject({ priority: 'hot', responsibles: ['E1 Тестов', 'E2 Тестов'] })
    expect(success(await tool('m1', 'get_task', { task_id: second })).task.priority).toBe('high')
  })
})
