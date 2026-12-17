import {
  DeletePlaceInput,
  JournalQuery,
  PlaceInput,
  SetPersonRightsInput,
  UnitRightsInput,
  hasRight,
  type AdminGroupDto,
  type AdminUsersDto,
  type FillOfficesResultDto,
  type JournalPageDto,
  type PersonRightsDto,
  type PlaceDto,
  type PlacesDto,
  type UserDto,
} from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { apiError } from '../../http/errors'
import { requireActor, requireRight } from '../../http/session'
import { liveHub } from '../chats/hub'
import { ChatGroups } from '../chats/groups'
import { refreshLive } from '../chats/service'
import { unblockUser } from '../people/service'
import { loadAdminUsers } from '../people/registry'
import { loadDirectionSettings } from '../org/direction-settings'
import type { ModuleOptions } from '../types'
import {
  createPlace,
  deletePlace,
  fillOfficesFromManagers,
  loadJournal,
  loadPersonRightsFor,
  loadPlaces,
  renamePlace,
  setPersonRights,
  setUnitRights,
} from './service'

const IdParams = z.object({ id: z.string() })

/**
 * The «Администрирование» routes (contract: packages/shared/src/model/admin.ts). Each handler checks the session, then its
 * right, and only then reads the body: the actor's rights are the ones the server loaded for this request, never a
 * word of the request. Every change lands in the admin journal in the transaction of the change (service.ts).
 */
export const adminRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  const groups = new ChatGroups(db)
  const changed = () => liveHub.broadcast({ type: 'directory.changed' })
  // The change is committed: open live channels take the new rights now. A failed read of them is not an error of the call —
  // the hub has already closed those sockets (their rights cannot be told, the page opens new ones) — but it is logged.
  const resync = (ids: string[], tasksMayChange = false) =>
    refreshLive(db, ids, tasksMayChange).catch((error) => app.log.warn(error, 'live channels not refreshed'))

  app.get('/admin/users', async (request, reply): Promise<AdminUsersDto> => {
    reply.header('Cache-Control', 'no-store')
    return loadAdminUsers(db, requireActor(request))
  })

  // ---------- rights ----------

  app.get('/admin/directions', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return loadDirectionSettings(db, requireActor(request))
  })

  app.get('/users/:id/rights', async (request): Promise<PersonRightsDto> => {
    return loadPersonRightsFor(db, requireActor(request), IdParams.parse(request.params).id)
  })

  app.put('/users/:id/rights', async (request): Promise<PersonRightsDto> => {
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    const input = SetPersonRightsInput.parse(request.body)
    const result = await setPersonRights(db, actor, id, input)
    changed()
    await resync([id], input.taskVisibility !== undefined || input.rights.see_all_tasks !== undefined)
    return result
  })

  app.put('/units/:id/rights', async (request): Promise<PlaceDto> => {
    const actor = requireRight(request, 'grant_rights')
    const { id } = IdParams.parse(request.params)
    const { rights } = UnitRightsInput.parse(request.body)
    const { place, affected } = await setUnitRights(db, actor, id, rights)
    changed()
    await resync(affected, true)
    return place
  })

  // ---------- departments and offices ----------

  app.get('/admin/places', async (request): Promise<PlacesDto> => {
    const actor = requireActor(request)
    if (!hasRight(actor, 'manage_units') && !hasRight(actor, 'grant_rights')) throw apiError(403, 'forbidden')
    return loadPlaces(db)
  })

  for (const [path, kind] of [['units', 'unit'], ['offices', 'office']] as const) {
    app.post(`/${path}`, async (request, reply): Promise<PlaceDto> => {
      const actor = requireRight(request, 'manage_units')
      const place = await createPlace(db, actor, kind, PlaceInput.parse(request.body).name)
      changed()
      reply.code(201)
      return place
    })

    app.patch(`/${path}/:id`, async (request): Promise<PlaceDto> => {
      const actor = requireRight(request, 'manage_units')
      const { id } = IdParams.parse(request.params)
      const place = await renamePlace(db, actor, kind, id, PlaceInput.parse(request.body).name)
      changed()
      return place
    })

    app.delete(`/${path}/:id`, async (request, reply) => {
      const actor = requireRight(request, 'manage_units')
      const { id } = IdParams.parse(request.params)
      const affected = await deletePlace(db, actor, kind, id, DeletePlaceInput.parse(request.body).confirmPeople)
      changed()
      await resync(affected, true)
      return reply.code(204).send()
    })
  }

  app.post('/admin/offices/fill-from-managers', async (request): Promise<FillOfficesResultDto> => {
    const actor = requireRight(request, 'manage_units')
    const result = await fillOfficesFromManagers(db, actor)
    if (result.filled > 0) changed()
    return result
  })

  // ---------- blocked accounts ----------

  app.post('/users/:id/unblock', async (request): Promise<UserDto> => {
    const actor = requireRight(request, 'block')
    const user = await unblockUser(db, actor, IdParams.parse(request.params).id)
    changed()
    return user
  })

  // ---------- the journal ----------

  app.get('/admin/journal', async (request): Promise<JournalPageDto> => {
    requireRight(request, 'grant_rights')
    return loadJournal(db, JournalQuery.parse(request.query))
  })

  // ---------- others' groups, without their messages or members ----------

  app.get('/admin/chats', async (request): Promise<AdminGroupDto[]> => groups.adminList(requireRight(request, 'manage_groups')))

  app.delete('/admin/chats/:id', async (request, reply) => {
    const actor = requireRight(request, 'manage_groups')
    await groups.adminRemove(actor, IdParams.parse(request.params).id)
    return reply.code(204).send()
  })
}

/** Every route of the contract, for the test that they are all mounted (a 404 means one is missing). */
export const ADMIN_ROUTES: readonly { method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'; url: string }[] = [
  { method: 'GET', url: '/api/admin/users' },
  { method: 'GET', url: '/api/users/:id/rights' },
  { method: 'PUT', url: '/api/users/:id/rights' },
  { method: 'PUT', url: '/api/units/:id/rights' },
  { method: 'GET', url: '/api/admin/places' },
  { method: 'POST', url: '/api/units' },
  { method: 'POST', url: '/api/offices' },
  { method: 'PATCH', url: '/api/units/:id' },
  { method: 'PATCH', url: '/api/offices/:id' },
  { method: 'DELETE', url: '/api/units/:id' },
  { method: 'DELETE', url: '/api/offices/:id' },
  { method: 'POST', url: '/api/admin/offices/fill-from-managers' },
  { method: 'POST', url: '/api/users/:id/unblock' },
  { method: 'GET', url: '/api/admin/journal' },
  { method: 'GET', url: '/api/admin/chats' },
  { method: 'DELETE', url: '/api/admin/chats/:id' },
]
