import { randomUUID } from 'node:crypto'
import { moscowParts, type DailyReportDay, type DailyReportOwnItemInput, type SaveDailyReportInput } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dailyReportDays, dailyReportOwnItems, tasks } from '../../db/schema'
import type { Person } from '../../test/company'
import { removalFixture, type RemovalFixture } from '../../test/removal-support'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { liveHub } from '../chats/hub'

describe.skipIf(!TEST_DATABASE_URL)('permanent task removal from daily reports', { timeout: 60_000 }, () => {
  let f: RemovalFixture
  beforeAll(async () => { f = await removalFixture('removal-daily-reports') }, 60_000)
  afterAll(async () => { await f?.close() }, 60_000)

  it('erases report snapshots on commit, keeps the remaining report and blocks deleted-item replays', async () => {
    const date = moscowParts(new Date()).date
    const makeReminder = (who: Person) => ({ userId: f.company.ids[who], date, remindedAt: new Date() })
    await f.db.insert(dailyReportDays).values([makeReminder('m1'), makeReminder('e1'), makeReminder('e2')])
    const own = (title: string, dueDate: string): DailyReportOwnItemInput => ({ id: randomUUID(), title, dueDate, status: 'active' })
    const removed = own('Own report task to erase', '2099-12-29')
    const kept = own('Own report task to retain', '2099-12-30')
    const save = (who: Person, input: SaveDailyReportInput) => f.company.call(who, 'PUT', `/api/daily-reports/${date}`, input)
    const saveOk = async (who: Person, input: SaveDailyReportInput) => {
      const response = await save(who, input)
      expect(response.statusCode).toBe(200)
      return response.json<DailyReportDay>().report!
    }
    const initial = await saveOk('m1', { expectedVersion: 0, workedTaskIds: [], ownItems: [removed, kept] })
    const rootId = initial.ownItems[0]!.taskId
    const child = await f.make('m1', { parentId: rootId, title: 'Child task to erase' })
    const keepFirst = await f.make('m1', { title: 'First task to retain' })
    const keepLast = await f.make('m1', { title: 'Last task to retain' })
    const unrelated = await saveOk('e2', { expectedVersion: 0, workedTaskIds: [], ownItems: [own('Unrelated report', '2099-12-31')] })
    const lastInput = { expectedVersion: initial.version, workedTaskIds: [rootId], ownItems: [removed, kept] }
    const authorReport = await saveOk('m1', lastInput)
    const employeeReport = await saveOk('e1', { expectedVersion: 0, workedTaskIds: [keepLast.id, child.id, keepFirst.id], ownItems: [] })
    const author = await f.actor('m1')
    const preview = await f.removal.preview(author, rootId)
    const reports = () => f.db.select().from(dailyReportDays).orderBy(dailyReportDays.id)
    const items = () => f.db.select().from(dailyReportOwnItems).orderBy(dailyReportOwnItems.itemId)
    const originalReports = await reports()
    const originalItems = await items()
    const publish = vi.spyOn(liveHub, 'publish')

    try {
      await f.testDb.pool.query(`CREATE FUNCTION fail_report_task_removal() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic task removal failure' USING ERRCODE='23514'; END $$`)
      await f.testDb.pool.query('CREATE TRIGGER fail_report_task_removal BEFORE DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION fail_report_task_removal()')
      try {
        await expect(f.removal.remove(author, rootId, preview.previewToken)).rejects.toMatchObject({ cause: { code: '23514' } })
        expect(await reports()).toEqual(originalReports)
        expect(await items()).toEqual(originalItems)
        expect(publish).not.toHaveBeenCalled()
      } finally {
        await f.testDb.pool.query('DROP TRIGGER fail_report_task_removal ON tasks')
        await f.testDb.pool.query('DROP FUNCTION fail_report_task_removal()')
      }

      const receipt = await f.removal.remove(author, rootId, preview.previewToken)
      expect(receipt.removedTaskIds.sort()).toEqual([rootId, child.id].sort())
      expect(publish).toHaveBeenCalledWith(expect.arrayContaining([author.id, f.company.ids.e1]), { type: 'daily.reports.changed' })
      const rows = await reports()
      expect(rows.find(row => row.reportId === authorReport.id)).toMatchObject({
        messageId: authorReport.messageId, workedTasks: [], ownItemIds: [kept.id],
      })
      expect(rows.find(row => row.reportId === employeeReport.id)).toMatchObject({
        messageId: employeeReport.messageId, workedTasks: [{ id: keepLast.id, title: keepLast.title }, { id: keepFirst.id, title: keepFirst.title }],
      })
      expect(rows.find(row => row.reportId === unrelated.id)).toEqual(originalReports.find(row => row.reportId === unrelated.id))
      const storedItems = await items()
      expect(storedItems.find(item => item.itemId === removed.id)).toMatchObject({ taskId: null, title: null, dueDate: null, status: null })
      expect(storedItems.filter(item => item.itemId !== removed.id)).toEqual(originalItems.filter(item => item.itemId !== removed.id))
      const history = await f.company.call('d1', 'GET', `/api/daily-reports/history/${author.id}`)
      expect(history.statusCode).toBe(200)
      const [redacted] = history.json<DailyReportDay[]>()
      expect(redacted?.report).toMatchObject({ id: authorReport.id, messageId: authorReport.messageId, workedTasks: [], ownItems: [initial.ownItems[1]] })

      expect((await save('m1', lastInput)).statusCode).toBe(409)
      expect((await save('m1', {
        expectedVersion: redacted!.report!.version, workedTaskIds: [], ownItems: [removed, kept],
      })).statusCode).toBe(409)
      expect(await f.removal.remove(author, rootId, preview.previewToken)).toEqual(receipt)
      expect(await reports()).toEqual(rows)
      expect(await items()).toEqual(storedItems)
      expect(await f.db.select().from(tasks).where(eq(tasks.title, removed.title))).toEqual([])
      expect(publish.mock.calls.filter(([, event]) => event.type === 'daily.reports.changed')).toHaveLength(1)
    } finally { publish.mockRestore() }
  })
})
