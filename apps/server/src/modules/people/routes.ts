import fastifyMultipart from '@fastify/multipart'
import {
  AVATAR_MAX_BYTES,
  CreateUserInput,
  UpdateMyContactsInput,
  UpdateUserInput,
  type CreateUserResponse,
  type EmployeeCardDto,
  type InviteLinkResponse,
  type UserDto,
} from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { apiError } from '../../http/errors'
import { requireActor } from '../../http/session'
import { createStorage, StorageNotFoundError } from '../../storage'
import { detectMime, SNIFF_BYTES } from '../attachments/files'
import { liveHub } from '../chats/hub'
import { refreshLive } from '../chats/service'
import type { ModuleOptions } from '../types'
import { findAvatarKey, isAvatarMime, notAnImage, removeAvatar, setAvatar } from './avatar'
import { disableUser, inviteUser, issuePasswordLink, loadEmployeeCard, reissueInvite, updateOwnContacts, updateUser } from './service'
import { listPendingInvites, revokePendingInvite } from './pending-invites'
import { revokeUserWebSessions } from './web-sessions'

// People: the employee card, invites, job titles, managers, own contacts (contract in
// packages/shared/src/model/api.ts, access rules). Every change tells connected
// clients to refetch the directory; a change of someone's rights (department, «Администратор»), account or sign-in
// also reaches their open live channels at once (refreshLive).

const IdParams = z.object({ id: z.string() })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const noFile = () => apiError(400, 'validation', { message: 'Выберите картинку (поле file)' })
const tooLarge = () => apiError(413, 'validation', { message: 'Фото больше 5 МБ' })

const changed = () => liveHub.broadcast({ type: 'directory.changed' })

export const peopleRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  const storage = createStorage(config)
  // The change is committed: a failed read of the rights is not an error of the call — the hub has already closed those sockets
  // (their rights cannot be told, the page opens new ones) — but it is logged.
  const resync = (ids: string[]) => refreshLive(db, ids).catch((error) => app.log.warn(error, 'live channels not refreshed'))

  // Scoped to this plugin: only these routes accept multipart bodies.
  await app.register(fastifyMultipart, { limits: { fileSize: AVATAR_MAX_BYTES, files: 1, fields: 5, parts: 6 } })

  app.get('/invites', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return listPendingInvites(db, requireActor(request))
  })

  app.delete('/invites/:id', async (request, reply) => {
    await revokePendingInvite(db, requireActor(request), IdParams.parse(request.params).id)
    return reply.code(204).send()
  })

  app.get('/users/:id', async (request): Promise<EmployeeCardDto> => {
    const actor = requireActor(request)
    return loadEmployeeCard(db, actor, IdParams.parse(request.params).id)
  })

  app.post('/users', async (request, reply): Promise<CreateUserResponse> => {
    const actor = requireActor(request)
    const input = CreateUserInput.parse(request.body)
    const created = await inviteUser(db, actor, input, { publicUrl: config.PUBLIC_URL })
    changed()
    reply.code(201)
    return created
  })

  // Registered before /users/:id so "me" is not taken for an id.
  app.patch('/users/me', async (request): Promise<UserDto> => {
    const actor = requireActor(request)
    const input = UpdateMyContactsInput.parse(request.body)
    const user = await updateOwnContacts(db, actor.id, input)
    changed()
    return user
  })

  app.patch('/users/:id', async (request): Promise<UserDto> => {
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    const input = UpdateUserInput.parse(request.body)
    const user = await updateUser(db, actor, id, input)
    changed()
    await resync([id])
    return user
  })

  app.put('/users/me/avatar', async (request): Promise<UserDto> => {
    const actor = requireActor(request)
    if (!request.isMultipart()) throw noFile()
    let body: Buffer
    try {
      const part = await request.file()
      if (!part || part.fieldname !== 'file') throw noFile()
      body = await part.toBuffer()
      if (part.file.truncated) throw tooLarge()
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') throw tooLarge()
      throw error
    }
    if (body.length === 0) throw noFile()
    const mime = detectMime(body.subarray(0, SNIFF_BYTES), undefined)
    if (!isAvatarMime(mime)) throw notAnImage()
    const user = await setAvatar(db, storage, actor.id, body, mime)
    changed()
    return user
  })

  app.delete('/users/me/avatar', async (request): Promise<UserDto> => {
    const actor = requireActor(request)
    const user = await removeAvatar(db, storage, actor.id)
    changed()
    return user
  })

  // Photos of disabled people are still shown (their old tasks and chats keep a face).
  app.get('/users/:id/avatar', async (request, reply) => {
    requireActor(request)
    const { id } = IdParams.parse(request.params)
    const key = UUID.test(id) ? await findAvatarKey(db, id) : null
    if (!key) throw apiError(404, 'not_found')
    let object
    try {
      object = await storage.get(key)
    } catch (error) {
      if (error instanceof StorageNotFoundError) throw apiError(404, 'not_found')
      throw error
    }
    // Photos are small; the type is read from the magic bytes again instead of being stored.
    const bytes = Buffer.concat(await object.stream.toArray())
    return reply
      .type(detectMime(bytes.subarray(0, SNIFF_BYTES), undefined))
      .header('Content-Length', bytes.length)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(bytes)
  })

  app.post('/users/:id/invite', async (request): Promise<InviteLinkResponse> => {
    // Right 10 for an account that was signed into (it hands the account over), right 1 before the first sign-in: the
    // service looks at the account to tell (decision 3).
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    const link = await reissueInvite(db, actor, id, { publicUrl: config.PUBLIC_URL })
    // The sessions are gone: the live channels of the account close now, not at the next heartbeat.
    await liveHub.refresh([id], async () => new Map()).catch(() => {})
    return link
  })

  // «Новый пароль»: only the link is made here; nothing is closed until the person uses it (auth/routes.ts), so no live channel is touched.
  app.post('/users/:id/password-link', async (request): Promise<InviteLinkResponse> => {
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    return issuePasswordLink(db, actor, id, { publicUrl: config.PUBLIC_URL })
  })

  app.post('/users/:id/revoke-sessions', async (request, reply) => {
    const removed = await revokeUserWebSessions(db, requireActor(request), IdParams.parse(request.params).id)
    liveHub.closeSessions(removed)
    return reply.code(204).send()
  })

  app.post('/users/:id/disable', async (request): Promise<UserDto> => {
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    const user = await disableUser(db, actor, id)
    changed()
    // A blocked person is no one by definition: the live channels close now, with no read of the database to fail.
    await liveHub.refresh([id], async () => new Map())
    return user
  })
}
