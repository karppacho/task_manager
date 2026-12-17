import { ConfirmDepartmentDivisionsInput, ConfirmHeadsInput, DepartmentDivisions, DivisionInput, HeadAssignmentsInput, OfficeStructureInput, UpdateDivisionInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireActor, requireRight } from '../../http/session'
import { liveHub } from '../chats/hub'
import { loadCompanyStructure } from '../org/org'
import type { ModuleOptions } from '../types'
import { archiveDivision, confirmDepartmentDivisions, confirmHeads, deleteDivision, divisionDependencies,
  previewDepartmentDivisions, previewHeads, saveDivision, saveOfficeStructure } from './service'

const Id = z.object({ id: z.uuid() })
const Archive = z.object({ archived: z.boolean() })
// Payload-free invalidations after COMMIT: never disclose task titles to structure administrators.
const changed = () => { liveHub.broadcast({ type: 'directory.changed' }); liveHub.broadcast({ type: 'tasks.resync' }) }

export const structureRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.get('/divisions', async (request) => { requireActor(request); return (await loadCompanyStructure(db)).divisions })
  app.get('/divisions/:id/dependencies', async (request) => {
    requireRight(request, 'manage_units')
    return divisionDependencies(db, Id.parse(request.params).id)
  })
  app.post('/divisions', async (request, reply) => {
    const actor = requireRight(request, 'manage_units')
    const result = await saveDivision(db, actor, null, DivisionInput.parse(request.body))
    changed(); reply.code(201); return result
  })
  app.patch('/divisions/:id', async (request) => {
    const actor = requireRight(request, 'manage_units')
    const result = await saveDivision(db, actor, Id.parse(request.params).id, UpdateDivisionInput.parse(request.body))
    changed(); return result
  })
  app.post('/divisions/:id/archive', async (request) => {
    const actor = requireRight(request, 'manage_units')
    const result = await archiveDivision(db, actor, Id.parse(request.params).id, Archive.parse(request.body).archived)
    changed(); return result
  })
  app.delete('/divisions/:id', async (request, reply) => {
    await deleteDivision(db, requireRight(request, 'manage_units'), Id.parse(request.params).id)
    changed(); return reply.code(204).send()
  })
  app.put('/offices/:id/structure', async (request) => {
    const result = await saveOfficeStructure(db, requireRight(request, 'manage_units'), Id.parse(request.params).id, OfficeStructureInput.parse(request.body))
    changed(); return result
  })
  app.post('/units/:id/divisions/preview', async (request) => previewDepartmentDivisions(db, requireRight(request, 'manage_units'), Id.parse(request.params).id, DepartmentDivisions.parse(request.body)))
  app.put('/units/:id/divisions', async (request) => {
    const actor = requireRight(request, 'manage_units')
    const input = ConfirmDepartmentDivisionsInput.parse(request.body)
    const result = await confirmDepartmentDivisions(db, actor, Id.parse(request.params).id, input.placement, input.previewToken)
    changed(); return result
  })
  app.post('/admin/structure/heads/preview', async (request) => previewHeads(db, requireRight(request, 'manage_units'), HeadAssignmentsInput.parse(request.body)))
  app.post('/admin/structure/heads/confirm', async (request, reply) => {
    const actor = requireRight(request, 'manage_units')
    const input = ConfirmHeadsInput.parse(request.body)
    await confirmHeads(db, actor, input.plan, input.previewToken)
    changed(); return reply.code(204).send()
  })
}
