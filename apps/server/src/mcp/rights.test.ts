import type { HotRequestDto, Task } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { hotRequests, tasks } from '../db/schema'
import type { Person } from '../test/company'
import { grantPerson, grantUnit, makeUnit, place } from '../test/rights'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

// Dropping the test database (useMcp's afterAll) takes longer than the default 10 s when several suites run at once.
vi.setConfig({ hookTimeout: 60_000 })

/**
 * The assistant sees and may exactly what the person's administrator rights give: who they are, «Горит» by right 9,
 * the answers of right 11, the words of the refusals. The rights are read at every call, so a change is the next call's.
 */
describe.skipIf(!TEST_DATABASE_URL)('administrator rights for the assistant', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const id = (who: Person) => mcp.company.ids[who]
  const db = () => mcp.testDb.db

  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const refusal = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    return result.structuredContent!
  }

  async function createTask(who: Person, body: Record<string, unknown>): Promise<Task> {
    const response = await mcp.company.call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: TOMORROW, ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  describe('get_context', () => {
    it('names the rights the person holds now, in numbers and words, and whether they see every task', async () => {
      const plain = ok(await tool('e1', 'get_context'))
      expect(plain).toMatchObject({ sees_all_tasks: false, rights: [] })
      expect(text(await tool('e1', 'get_context'))).not.toContain('Права администратора')

      await grantPerson(db(), id('e1'), { see_all_tasks: true, set_hot: true })
      const result = await tool('e1', 'get_context')
      expect(ok(result)).toMatchObject({
        sees_all_tasks: true,
        rights: [
          { number: 5, key: 'see_all_tasks', label: 'Видеть все задачи' },
          { number: 9, key: 'set_hot', label: 'Ставить «Горит» на любые видимые задачи' },
        ],
      })
      expect(text(result)).toContain('Видите все задачи компании')
      expect(text(result)).toContain('Права администратора: Видеть все задачи; Ставить «Горит» на любые видимые задачи.')

      // A department’s right, the person’s own «нет» over it, and the right taken away: at the next call.
      const unit = await makeUnit(db(), 'Контроль')
      await place(db(), id('e1'), { unitId: unit })
      await grantPerson(db(), id('e1'), { see_all_tasks: false })
      await grantUnit(db(), unit, ['see_all_tasks', 'see_pulse'])
      const third = ok(await tool('e1', 'get_context'))
      expect(third.rights.map((right: { number: number }) => right.number)).toEqual([7])
      expect(third.sees_all_tasks).toBe(false)
      await grantPerson(db(), id('e1'), {})
      await grantUnit(db(), unit, [])
      expect(ok(await tool('e1', 'get_context')).rights).toEqual([])
    })

    it('says «все» for the owner and an administrator, who hold all eleven', async () => {
      for (const who of ['o', 'adm'] as const) {
        const result = await tool(who, 'get_context')
        expect(ok(result).rights, who).toHaveLength(11)
        expect(ok(result).sees_all_tasks, who).toBe(true)
        expect(text(result), who).toContain('Права администратора: все.')
      }
    })
  })

  describe('«Горит» by right 9', () => {
    it('lets the holder set it through update_task on a task they did not set, and tells them what they may replace', async () => {
      const task = await createTask('m1', { responsibleId: id('e1'), coexecutorIds: [id('l2')] })
      const refused = refusal(await tool('l2', 'update_task', { task_id: task.id, priority: 'hot' }))
      expect(refused).toMatchObject({ code: 'forbidden' })
      expect(refused.message).toContain('сотрудник с правом менять чужие задачи')

      await grantPerson(db(), id('l2'), { set_hot: true })
      expect(ok(await tool('l2', 'update_task', { task_id: task.id, priority: 'hot' })).task.priority).toBe('hot')
      // Taking the flag off is theirs as well; any other change of the task is not.
      expect(ok(await tool('l2', 'update_task', { task_id: task.id, priority: 'high' })).task.priority).toBe('high')
      expect(refusal(await tool('l2', 'update_task', { task_id: task.id, title: 'Моё' })).code).toBe('forbidden')
      await grantPerson(db(), id('l2'), {})
    })

    it('offers to replace another author’s hot task only when the person sees it; otherwise it is asked for', async () => {
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
      const hot = await createTask('m2', { title: 'Горящая чужая', responsibleId: id('e3'), priority: 'hot' })
      const mine = await createTask('l2', { title: 'Моя', responsibleId: id('e3'), priority: 'high' })

      await grantPerson(db(), id('l2'), { set_hot: true })
      const blind = refusal(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot' }))
      expect(blind.code).toBe('hot_limit')
      expect(blind.details).toMatchObject({ conflicting_task_id: hot.id, can_replace: false })
      expect(blind.message).toContain('Заменить её сразу вы не можете')
      expect(blind.message).toContain('сотрудник с правом на «Горит»')

      await grantPerson(db(), id('l2'), { set_hot: true, see_all_tasks: true })
      const sighted = refusal(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot' }))
      expect(sighted.details).toMatchObject({ can_replace: true, conflicting_task_title: 'Горящая чужая' })
      expect(sighted.message).toContain('Её можно заменить')
      const replaced = ok(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot', replace_hot: true }))
      expect(replaced.task.priority).toBe('hot')
      expect((await db().select().from(tasks).where(eq(tasks.id, hot.id)))[0]!.priority).toBe('high')

      // Seeing it without right 9 is not enough.
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.id, mine.id))
      await db().update(tasks).set({ priority: 'hot' }).where(eq(tasks.id, hot.id))
      await grantPerson(db(), id('l2'), { see_all_tasks: true })
      expect(refusal(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot' })).details).toMatchObject({ can_replace: false })
      await grantPerson(db(), id('l2'), {})
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.id, hot.id))
    })
  })

  describe('requests for «Горит» and right 11', () => {
    it('shows the request to whoever answers for the author — their task card says waiting_for_me, their queue lists it', async () => {
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
      await db().update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
      const hot = await createTask('m2', { title: 'Горит у e3', responsibleId: id('e3'), priority: 'hot' })
      const asking = await createTask('l2', { title: 'Просит огня', responsibleId: id('e3'), priority: 'high' })
      const asked = await mcp.company.call('l2', 'POST', `/api/tasks/${asking.id}/hot-request`, { comment: 'срочно' })
      expect(asked.statusCode, asked.body).toBe(201)
      const request = asked.json<HotRequestDto>()

      const waiting = async (who: Person) => ok(await tool(who, 'get_task', { task_id: hot.id })).hot_requests[0]?.waiting_for_me
      const queued = async (who: Person) => (ok(await tool(who, 'my_queue')).hot_requests as { id: string }[]).map((item) => item.id)
      // d2 sees the task (the branch of m2 and e3) but is neither its author nor holds a right.
      expect(await waiting('m2')).toBe(true)
      expect(await waiting('d2')).toBe(false)
      expect(await queued('m2')).toEqual([request.id])
      expect(await queued('d2')).toEqual([])

      await grantPerson(db(), id('d2'), { edit_tasks: true })
      expect(await waiting('d2')).toBe(true)
      expect(await queued('d2')).toEqual([request.id])
      // m1 holds the right but does not see the hot task: nothing to answer there.
      await grantPerson(db(), id('m1'), { edit_tasks: true })
      expect(await queued('m1')).toEqual([])
      expect(await waiting('o')).toBe(true)

      const decided = ok(await tool('d2', 'decide_hot_request', { task_id: hot.id, approve: true }))
      expect(decided.request.state).toBe('approved')
      await grantPerson(db(), id('d2'), {})
      await grantPerson(db(), id('m1'), {})
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
    })

    it('says who decides in the words of the rights, and lets right 11 do what the author does', async () => {
      const task = await createTask('m1', { responsibleId: id('e1'), coexecutorIds: [id('l2')] })
      const denied = refusal(await tool('l2', 'cancel_task', { task_id: task.id, comment: 'не нужна' }))
      expect(denied.code).toBe('forbidden')
      expect(denied.message).toContain('сотрудник с правом менять чужие задачи')
      expect(refusal(await tool('l2', 'remind_task', { task_id: task.id })).message).toContain('сотрудник с правом менять чужие задачи')

      await grantPerson(db(), id('l2'), { edit_tasks: true })
      expect(ok(await tool('l2', 'remind_task', { task_id: task.id })).task.id).toBe(task.id)
      expect(ok(await tool('l2', 'update_task', { task_id: task.id, title: 'Переименована правом 11' })).task.title).toBe('Переименована правом 11')
      expect(ok(await tool('l2', 'cancel_task', { task_id: task.id, comment: 'не нужна' })).task.cancelled).toBe(true)
      await grantPerson(db(), id('l2'), {})
    })
  })
})
