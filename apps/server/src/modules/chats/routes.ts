import websocket from '@fastify/websocket'
import {
  AddChatMembersInput,
  CreateDirectChatInput,
  CreateGroupChatInput,
  LIVE_PROTOCOL,
  MessageEditInput,
  MessageInput,
  UpdateChatInput,
} from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { clientRunId, type SocketObservation } from '../../http/observability'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { ChatGroups } from './groups'
import { liveHub, SESSION_ENDED_CODE, TEMPORARY_FAILURE_CODE } from './hub'
import { ChatService, PAGE_DEFAULT, PAGE_MAX, sessionActor } from './service'

type WithChat = { Params: { chatKey: string } }
type WithId = { Params: { id: string } }

const PageQuery = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
})

/**
 * The protocol a socket asked for with `?v=`: the newest one this server speaks, at the most. No `v` — or one that is no whole number —
 * is the app from before «Долг» 16, protocol 1.
 */
export function protocolOf(query: unknown): number {
  const asked = Number((query as { v?: unknown } | null)?.v)
  return Number.isInteger(asked) && asked >= 1 ? Math.min(asked, LIVE_PROTOCOL) : 1
}

/** An unavailable DB is not proof that a session ended. Do not make a transient failure sign a phone out. */
export function closeUpgradeError(socket: WebSocket, error: unknown, observation?: SocketObservation): void {
  const ended = error instanceof ApiHttpError && error.status === 401
  observation?.reason(ended ? 'session-ended' : 'server-error')
  socket.close(ended ? SESSION_ENDED_CODE : TEMPORARY_FAILURE_CODE, ended ? 'session ended' : 'temporary failure')
}

/** Task chats, the general chat, unread counters and the /api/ws live channel. Routes: packages/shared/src/model/api.ts. */
export const chatRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, notifier }) => {
  const service = new ChatService(db, notifier)
  const groups = new ChatGroups(db)

  app.get('/chats/unread', async (request) => service.unread(requireActor(request)))

  // Group and direct chats. Static paths (/chats/deleted, /chats/direct, /chats/unread) win over /chats/:id.
  app.get('/chats', async (request) => groups.list(requireActor(request)))
  app.get('/chats/deleted', async (request) => groups.deleted(requireActor(request)))
  app.get<WithId>('/chats/:id', async (request) => groups.get(requireActor(request), request.params.id))

  app.post('/chats', async (request, reply) => {
    const chat = await groups.createGroup(requireActor(request), CreateGroupChatInput.parse(request.body))
    reply.code(201)
    return chat
  })

  app.post('/chats/direct', async (request) => groups.openDirect(requireActor(request), CreateDirectChatInput.parse(request.body)))

  app.patch<WithId>('/chats/:id', async (request) =>
    groups.rename(requireActor(request), request.params.id, UpdateChatInput.parse(request.body)),
  )

  app.post<WithId>('/chats/:id/members', async (request) =>
    groups.addMembers(requireActor(request), request.params.id, AddChatMembersInput.parse(request.body)),
  )

  app.delete<{ Params: { id: string; userId: string } }>('/chats/:id/members/:userId', async (request, reply) => {
    await groups.removeMember(requireActor(request), request.params.id, request.params.userId)
    return reply.code(204).send()
  })

  app.post<WithId>('/chats/:id/close', async (request) => groups.close(requireActor(request), request.params.id))

  app.post<WithId>('/chats/:id/reopen', async (request) => groups.reopen(requireActor(request), request.params.id))

  app.post<WithId>('/chats/:id/restore', async (request) => groups.restore(requireActor(request), request.params.id))

  app.delete<WithId>('/chats/:id', async (request, reply) => {
    await groups.remove(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  app.get<WithChat>('/chats/:chatKey/messages', async (request) => {
    const actor = requireActor(request)
    return service.page(actor, request.params.chatKey, PageQuery.parse(request.query))
  })

  app.post<WithChat>('/chats/:chatKey/messages', async (request, reply) => {
    const actor = requireActor(request)
    const message = await service.post(actor, request.params.chatKey, MessageInput.parse(request.body))
    reply.code(201)
    return message
  })

  app.post<WithChat>('/chats/:chatKey/read', async (request, reply) => {
    await service.markRead(requireActor(request), request.params.chatKey)
    return reply.code(204).send()
  })

  app.patch<WithId>('/messages/:id', async (request) => {
    const actor = requireActor(request)
    return service.edit(actor, request.params.id, MessageEditInput.parse(request.body))
  })

  app.delete<WithId>('/messages/:id', async (request, reply) => {
    await service.remove(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  // Live channel: server -> client WsEvent frames only; whatever the client sends is ignored.
  await app.register(websocket, { options: { maxPayload: 4096 } })
  app.get(
    '/ws',
    {
      websocket: true,
      // Runs before the upgrade: without a session the handshake is answered with a plain 401.
      preValidation: async (request) => {
        await db.transaction(async (tx) => {
          await lockStructure(tx, 'read')
          await currentActor(tx, requireActor(request))
        })
      },
    },
    async (socket, request) => {
      const protocol = protocolOf(request.query)
      app.observability?.wsUpgraded(request)
      const observation = app.observability?.wsOpen({
        requestId: request.id,
        runId: clientRunId((request.query as { runId?: unknown })?.runId),
        protocol,
        actorId: request.actor?.id,
        role: request.actor?.role,
      })
      // Attach before awaiting DB reads: even a peer that closes during those reads has a recorded lifetime.
      socket.once('close', (code: number) => observation?.close(code))
      socket.on('error', () => observation?.reason('transport'))
      try {
        await db.transaction(async (tx) => {
          await lockStructure(tx, 'read')
          const actor = await currentActor(tx, requireActor(request))
          // Registration happens while the user lock is held: a reset either finds this socket or the session is already gone.
          // The peer can disconnect while these DB reads wait; its close event must not predate the hub's listeners.
          if (socket.readyState !== socket.OPEN) return
          liveHub.add(socket, {
            id: actor.id,
            role: actor.role,
            isAdmin: actor.isAdmin,
            rights: actor.rights,
            taskVisibilityScope: actor.taskVisibilityScope,
            sessionId: actor.sessionId,
            protocol,
            resolve: () => sessionActor(db, actor.sessionId),
            observation,
            checkError: () => app.observability?.wsCheckError(),
          })
        })
      } catch (error) {
        closeUpgradeError(socket, error, observation)
      }
    },
  )
}
