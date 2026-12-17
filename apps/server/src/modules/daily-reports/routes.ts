import { DateString, SaveDailyReportInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { DailyReportService } from './service'

const ReportDate = z.object({ date: DateString.refine(date => !date.startsWith('0000-')) })
const Employee = z.object({ userId: z.uuid().transform(id => id.toLowerCase()) })

export const dailyReportRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, notifier }) => {
  const reports = new DailyReportService(db, notifier)
  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.get('/daily-reports', request => reports.list(requireActor(request)))
  app.get('/daily-reports/latest', request => reports.latest(requireActor(request)))
  app.get('/daily-reports/candidates/:date', request => reports.candidates(requireActor(request), ReportDate.parse(request.params).date))
  app.get('/daily-reports/history/:userId', request => reports.history(requireActor(request), Employee.parse(request.params).userId))
  app.put('/daily-reports/:date', request => reports.save(
    requireActor(request), ReportDate.parse(request.params).date, SaveDailyReportInput.parse(request.body),
  ))
}
