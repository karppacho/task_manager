import { EmployeeTasksReadInput, type EmployeeTasksReadResponse } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { readEmployeeTasks } from './service'

export const employeeTaskRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.post('/employee-tasks/read', async (request, reply): Promise<EmployeeTasksReadResponse> => {
    reply.header('Cache-Control', 'no-store')
    return readEmployeeTasks(db, requireActor(request), EmployeeTasksReadInput.parse(request.body))
  })
}
