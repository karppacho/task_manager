import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checklistItems, hotRequests, tasks } from '../db/schema'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

vi.setConfig({ hookTimeout: 60_000 })

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/**
 * claude.ai reads only the text of a tool answer, ChatGPT the text and structuredContent. So whatever the next call needs
 * (ids of tasks, items, comments, requests and people, next_cursor, links) must stand in the text. Each test below
 * reads the ids out of the text alone and makes the next call with them, the way claude.ai has to.
 */
// Rights: o → d1 → m1 → e1, e2; o → d2 → m2 → e3; l2 is d1's assistant (src/test/company.ts).
describe.skipIf(!TEST_DATABASE_URL)('the text of an answer carries what the next call needs', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids

  beforeEach(async () => {
    await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
    await db().update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
  })

  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const refusal = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    return result.structuredContent!
  }
  async function create(who: Person, args: Record<string, unknown>) {
    return ok(await tool(who, 'create_task', { due_date: TOMORROW, ...args })).task as { id: string; url: string; updated_at: string }
  }
  /** The first capture group of `pattern` in the text of an answer. */
  const grab = (result: ToolResult, pattern: RegExp) => {
    const found = text(result).match(pattern)
    expect(found, `${pattern} in:\n${text(result)}`).not.toBeNull()
    return found![1]!
  }

  describe('get_task', () => {
    it('lets the assistant tick an item, fix its comment and open a subtask from the text alone', async () => {
      const parent = await create('m1', { title: 'Родитель', responsible: 'e1' })
      const subA = await create('m1', { title: 'Подзадача А', responsible: 'e1', parent_id: parent.id })
      const subB = await create('m1', { title: 'Подзадача Б', responsible: 'e2', parent_id: parent.id })
      const items: string[] = []
      for (const label of ['Купить фильтр', 'Проверить давление', 'Записать показания']) {
        items.push(ok(await tool('m1', 'checklist_add', { task_id: parent.id, text: label })).item.id)
      }
      ok(await tool('m1', 'checklist_update', { item_id: items[2], done: true }))
      const mine = ok(await tool('e1', 'add_comment', { task_id: parent.id, text: 'Начал' })).comment
      const theirs = ok(await tool('m1', 'add_comment', { task_id: parent.id, text: 'Хорошо' })).comment

      const card = await tool('e1', 'get_task', { task_id: parent.id })
      const body = text(card)
      expect(body).toContain('Чек-лист (1/3)')
      expect(body).toContain(`${items[0]} — не отмечен: «Купить фильтр»`)
      expect(body).toContain(`${items[1]} — не отмечен: «Проверить давление»`)
      expect(body).toContain(`${items[2]} — отмечен: «Записать показания»`)
      expect(body).toContain('Подзадачи (0/2)')
      expect(body).toContain(`${subA.id} «Подзадача А»`)
      expect(body).toContain(`${subB.id} «Подзадача Б»`)
      expect(body).toContain(`— E1 Тестов (id ${mine.id}, через нейросеть): Начал`)
      expect(body).toContain(`— M1 Тестов (id ${theirs.id}, через нейросеть): Хорошо`)
      expect(body).toContain(`Ссылка: https://tasks.example.test/?task=${parent.id}`)
      expect(body).toContain(`Приложить файл: https://tasks.example.test/?task=${parent.id}&attach=1`)

      // «Отметь первый пункт»: the id comes from the text.
      const firstItem = grab(card, new RegExp(`• (${UUID}) — не отмечен: «Купить фильтр»`))
      const ticked = ok(await tool('e1', 'checklist_update', { item_id: firstItem, done: true }))
      expect(ticked.checklist).toEqual({ done: 2, total: 3 })
      // «Исправь мой последний комментарий».
      const commentId = grab(card, new RegExp(`— E1 Тестов \\(id (${UUID})`))
      const edited = ok(await tool('e1', 'edit_comment', { comment_id: commentId, text: 'Начал, жду поставку' }))
      expect(edited.comment).toMatchObject({ id: mine.id, text: 'Начал, жду поставку' })
      // A subtask opens by its id.
      const subId = grab(card, new RegExp(`• (${UUID}) «Подзадача А»`))
      expect(ok(await tool('e1', 'get_task', { task_id: subId })).task).toMatchObject({ id: subA.id, parent_id: parent.id })
      // The subtask says whose it is.
      const subCard = await tool('e1', 'get_task', { task_id: subA.id })
      expect(text(subCard)).toContain(`Подзадача задачи «Родитель» (${parent.id})`)
    })

    it('shows the first 50 items and the first 30 subtasks, and says how many there are', async () => {
      const task = await create('m1', { title: 'Длинный чек-лист', responsible: 'e1' })
      await db()
        .insert(checklistItems)
        .values(Array.from({ length: 60 }, (_, index) => ({ taskId: task.id, text: `Пункт ${index + 1}`, sort: index })))
      const card = await tool('m1', 'get_task', { task_id: task.id })
      const body = text(card)
      expect(ok(card).checklist).toHaveLength(60)
      expect(body).toContain('Чек-лист (0/60)')
      expect(body).toContain('«Пункт 50»')
      expect(body).not.toContain('«Пункт 51»')
      expect(body).toContain('Показаны первые 50 из 60 пунктов.')
      expect(body.length).toBeLessThan(10_000)
    })

    it('names the requests «Горит» with their ids and the task that answers them', async () => {
      const holder = await create('m1', { title: 'Одна на всех', responsible: 'e1', priority: 'hot' })
      const asking = await create('d1', { title: 'Просящая', responsible: 'e1' })
      const sent = await tool('d1', 'request_hot', { task_id: asking.id })
      const request = ok(sent).request
      expect(text(sent)).toContain(`id запроса ${request.id}`)

      for (const [who, taskId] of [['m1', holder.id], ['d1', asking.id]] as const) {
        const body = text(await tool(who, 'get_task', { task_id: taskId }))
        expect(body, who).toContain(`Запрос «Горит» (id ${request.id})`)
        expect(body, who).toContain(`«Просящая» (${asking.id})`)
        expect(body, who).toContain(`«Одна на всех» (${holder.id})`)
      }
      expect(text(await tool('m1', 'get_task', { task_id: holder.id }))).toContain(`decide_hot_request по задаче ${holder.id}`)
    })
  })

  describe('my_queue', () => {
    it('names the task and the request that wait for a decision, and the notifications with their ids', async () => {
      const holder = await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      const asking = await create('d1', { title: 'Просит у d1', responsible: 'e1' })
      const request = ok(await tool('d1', 'request_hot', { task_id: asking.id })).request

      const due = await create('m1', { title: 'Перенос срока', responsible: 'e2' })
      ok(await tool('e2', 'accept_task', { task_id: due.id }))
      ok(await tool('e2', 'update_task', { task_id: due.id, due_date: '2099-01-21', reason: 'Поставка в пути' }))
      const fresh = await create('m1', { title: 'Ждёт принятия', responsible: 'e1' })

      const owner = await tool('m1', 'my_queue')
      const body = text(owner)
      // The hot request: the task to answer for (the holder), the asking task and the request itself.
      expect(body).toContain(`«Просит у d1» (${asking.id}) вместо «Горит у e1» (${holder.id})`)
      expect(body).toContain(`decide_hot_request по задаче ${holder.id} (id запроса ${request.id})`)
      // The due request: decide_due_request takes the task.
      expect(body).toMatch(new RegExp(`${due.id} «Перенос срока» — срок .*; E2 Тестов просит 2099-01-21: Поставка в пути`))

      const mineToAccept = text(await tool('e1', 'my_queue'))
      expect(mineToAccept).toContain(`${fresh.id} «Ждёт принятия»`)

      // Notifications: the id for mark_notifications_read, the task for get_task.
      const notifications = ok(owner).notifications
      expect(notifications.unread).toBeGreaterThan(0)
      for (const item of notifications.latest as { id: string; task_id: string | null }[]) {
        expect(body).toContain(`(id ${item.id}${item.task_id ? `, задача ${item.task_id}` : ''})`)
      }
      const chosen = grab(owner, new RegExp(`• [^\\n]*\\(id (${UUID})[,)]`))
      const marked = ok(await tool('m1', 'mark_notifications_read', { ids: [chosen] }))
      expect(marked.unread).toBe(notifications.unread - 1)
    })
  })

  describe('lists', () => {
    it('list_tasks: the ids of the page and the cursor of the next one', async () => {
      const made = []
      for (const day of ['2099-03-02', '2099-03-03', '2099-03-04']) made.push(await create('m1', { title: 'Страничная задача', responsible: 'e1', due_date: day }))
      const first = await tool('m1', 'list_tasks', { query: 'Страничная задача', limit: 2 })
      for (const task of made.slice(0, 2)) expect(text(first)).toContain(task.id)
      expect(text(first)).not.toContain(made[2]!.id)
      const cursor = grab(first, /cursor=(\S+) и теми же фильтрами/)
      expect(cursor).toBe(ok(first).next_cursor)
      const second = await tool('m1', 'list_tasks', { query: 'Страничная задача', limit: 2, cursor })
      expect(text(second)).toContain(made[2]!.id)
    })

    it('list_comments and get_history: the ids of the comments and the cursor of older records', async () => {
      const task = await create('m1', { title: 'Переписка', responsible: 'e1' })
      const comments = []
      for (const body of ['раз', 'два', 'три']) comments.push(ok(await tool('m1', 'add_comment', { task_id: task.id, text: body })).comment)

      const newest = await tool('m1', 'list_comments', { task_id: task.id, limit: 2 })
      expect(text(newest)).toContain(`id ${comments[2]!.id}`)
      expect(text(newest)).toContain(`id ${comments[1]!.id}`)
      const commentCursor = grab(newest, /cursor=(\S+) \(тот же task_id\)/)
      expect(commentCursor).toBe(ok(newest).next_cursor)
      const older = await tool('m1', 'list_comments', { task_id: task.id, limit: 2, cursor: commentCursor })
      expect(text(older)).toContain(`id ${comments[0]!.id}`)

      ok(await tool('e1', 'accept_task', { task_id: task.id }))
      const history = await tool('m1', 'get_history', { task_id: task.id, limit: 1 })
      const historyCursor = grab(history, /cursor=(\S+) \(тот же task_id\)/)
      expect(historyCursor).toBe(ok(history).next_cursor)
      expect(ok(await tool('m1', 'get_history', { task_id: task.id, limit: 1, cursor: historyCursor })).events).toHaveLength(1)
    })

    it('list_notifications: the id of every notification, its task and the cursor', async () => {
      await create('m2', { title: 'Уведомление раз', responsible: 'e3' })
      await create('m2', { title: 'Уведомление два', responsible: 'e3' })
      const page = await tool('e3', 'list_notifications', { limit: 1 })
      const [item] = ok(page).notifications as { id: string; task_id: string }[]
      expect(text(page)).toContain(`(id ${item!.id}, задача ${item!.task_id})`)
      const cursor = grab(page, /cursor=(\S+)\./)
      expect(cursor).toBe(ok(page).next_cursor)
      expect(ok(await tool('e3', 'list_notifications', { limit: 1, cursor })).notifications).toHaveLength(1)

      // The id from the text is what mark_notifications_read takes.
      const before = ok(page).unread as number
      expect(ok(await tool('e3', 'mark_notifications_read', { ids: [grab(page, new RegExp(`\\(id (${UUID}), задача`))] })).unread).toBe(before - 1)
    })
  })

  describe('people', () => {
    it('get_person, get_context and list_people say the id, and a choice between people carries ids', async () => {
      expect(text(await tool('m1', 'get_person', { person: 'e1' }))).toContain(`E1 Тестов (id ${ids().e1})`)
      expect(text(await tool('e1', 'get_context'))).toContain(`Вы — E1 Тестов (id ${ids().e1}, логин e1)`)
      expect(text(await tool('m1', 'list_people', { query: 'e2' }))).toContain(`(id ${ids().e2})`)

      // «Тестов» fits everybody: the choice lists the ids, and one of them is accepted back.
      const ambiguous = await tool('m1', 'create_task', { title: 'Кому-то', responsible: 'Тестов', due_date: TOMORROW })
      expect(refusal(ambiguous)).toMatchObject({ code: 'ambiguous_person' })
      const candidate = refusal(ambiguous).candidates[0] as { id: string; name: string }
      expect(text(ambiguous)).toContain(`${candidate.name} (`)
      expect(text(ambiguous)).toContain(`id ${candidate.id}`)
      const retried = await tool('m1', 'create_task', { title: 'Кому-то', responsible: grab(ambiguous, new RegExp(`id (${UUID})\\)`)), due_date: TOMORROW })
      expect(retried.isError, text(retried)).toBeUndefined()
    })
  })

  describe('writes', () => {
    it('create_task gives the id and the link; comments and checklist items give their ids', async () => {
      const created = await tool('m1', 'create_task', { title: 'Новая', responsible: 'e1', due_date: TOMORROW })
      const task = ok(created).task
      expect(text(created)).toContain(task.id)
      expect(text(created)).toContain(`Ссылка: https://tasks.example.test/?task=${task.id}`)

      const added = await tool('m1', 'add_comment', { task_id: task.id, text: 'Первый' })
      expect(text(added)).toContain(`(id ${ok(added).comment.id})`)
      const edited = await tool('m1', 'edit_comment', { comment_id: grab(added, new RegExp(`\\(id (${UUID})\\)`)), text: 'Первый, правка' })
      expect(ok(edited).comment).toMatchObject({ id: ok(added).comment.id, text: 'Первый, правка' })
      expect(ok(await tool('m1', 'delete_comment', { comment_id: ok(added).comment.id })).deleted).toBe(true)

      const item = await tool('m1', 'checklist_add', { task_id: task.id, text: 'Пункт' })
      expect(text(item)).toContain(`(id ${ok(item).item.id})`)
      const renamed = await tool('m1', 'checklist_update', { item_id: grab(item, new RegExp(`\\(id (${UUID})\\)`)), text: 'Пункт 2' })
      expect(ok(renamed).item).toMatchObject({ id: ok(item).item.id, text: 'Пункт 2' })

      const subtask = await tool('m1', 'create_task', { title: 'Под', responsible: 'e1', due_date: TOMORROW, parent_id: task.id })
      expect(text(subtask)).toContain(ok(subtask).task.id)
    })

    it('create_task with subtasks gives the id of each one: the next call takes it from the text', async () => {
      const made = await tool('m1', 'create_task', {
        title: 'С подзадачами',
        responsible: 'e1',
        due_date: TOMORROW,
        subtasks: [
          { title: 'Первая', responsible: 'e1', due_date: TOMORROW, checklist: ['Пункт А', 'Пункт Б'] },
          { title: 'Вторая', responsible: 'e2', due_date: TOMORROW },
        ],
      })
      const first = grab(made, new RegExp(`1\\. (${UUID}) «Первая»`))
      const second = grab(made, new RegExp(`2\\. (${UUID}) «Вторая»`))
      expect([first, second]).toEqual(ok(made).subtasks.map((sub: { id: string }) => sub.id))
      expect(grab(made, new RegExp(`Ссылка: https://tasks\\.example\\.test/\\?task=(${UUID})`))).toBe(ok(made).task.id)

      // «Открой вторую подзадачу» and «отметь пункт в первой»: the ids come from the text of the answer.
      const card = await tool('e2', 'get_task', { task_id: second })
      expect(text(card)).toContain('«Вторая»')
      expect(ok(card).task).toMatchObject({ id: second, parent_id: ok(made).task.id, responsible: 'E2 Тестов' })
      const opened = await tool('e1', 'get_task', { task_id: first })
      const item = grab(opened, new RegExp(`• (${UUID}) — не отмечен: «Пункт А»`))
      expect(ok(await tool('e1', 'checklist_update', { item_id: item, done: true })).checklist).toEqual({ done: 1, total: 2 })
    })

    it('decide_hot_request: several requests are listed with their hot_request_id, and one is chosen from the text', async () => {
      const holder = await create('m1', { title: 'Одна на всех', responsible: 'e1', priority: 'hot' })
      const first = await create('d1', { title: 'Первая просьба', responsible: 'e1' })
      const second = await create('l2', { title: 'Вторая просьба', responsible: 'e1' })
      ok(await tool('d1', 'request_hot', { task_id: first.id }))
      const askedSecond = ok(await tool('l2', 'request_hot', { task_id: second.id })).request

      const unclear = await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true })
      expect(refusal(unclear).code).toBe('ambiguous_request')
      const chosenId = grab(unclear, new RegExp(`«Вторая просьба» \\([^)]*hot_request_id (${UUID})\\)`))
      expect(chosenId).toBe(askedSecond.id)
      const chosen = await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true, hot_request_id: chosenId })
      expect(chosen.isError, text(chosen)).toBeUndefined()
      expect((await db().select().from(tasks).where(eq(tasks.id, second.id)))[0]!.priority).toBe('hot')
    })
  })
})
