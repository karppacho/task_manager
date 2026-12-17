import { CancelTaskReminderInput, CreateTaskReminderInput, TaskReminderListQuery, UpdateTaskReminderInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { TaskReminderService } from './service'

const Id = z.object({ id: z.string() })
export const taskReminderRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  const service = new TaskReminderService(db)
  app.get('/tasks/:id/reminder', request => service.getForTask(requireActor(request), Id.parse(request.params).id))
  app.post('/tasks/:id/reminder', async (request, reply) => reply.code(201).send(await service.create(requireActor(request), Id.parse(request.params).id, CreateTaskReminderInput.parse(request.body))))
  app.get('/task-reminders', request => service.list(requireActor(request), TaskReminderListQuery.parse(request.query)))
  app.patch('/task-reminders/:id', request => service.update(requireActor(request), Id.parse(request.params).id, UpdateTaskReminderInput.parse(request.body)))
  app.post('/task-reminders/:id/cancel', request => service.cancel(requireActor(request), Id.parse(request.params).id, CancelTaskReminderInput.parse(request.body)))
}
