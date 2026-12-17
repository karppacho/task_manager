import {
  AddTaskResponsiblesInput,
  ChecklistItemInput,
  ChecklistItemPatch,
  CoexecutorsInput,
  ObserversInput,
  CreateTaskInput,
  DecideDueRequestInput,
  DecideHotRequestInput,
  DeclineTaskInput,
  HotRequestInput,
  DueChangeRequestInput,
  TransitionInput,
  RemoveTaskResponsiblesInput,
  ReplaceTaskResponsibleInput,
  ReviewTaskResultInput,
  TaskArchiveQuery,
  TaskHistoryQuery,
  TaskSearchQuery,
  TasksByIdsInput,
  UpdateTaskInput,
  UpdateTaskProgressInput,
  ConfirmTaskRemovalInput,
  TaskAttentionAckInput,
  TaskAttentionPageQuery,
} from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { doneWindowStart } from './archive'
import { TaskService } from './service'
import { TaskRemovalService } from './removal'
import { createStorage } from '../../storage'
import { FileCleanupWorker } from '../attachments/cleanup'
import { TaskAttentionService } from './attention-service'
import { getTaskProgress, updateTaskProgress } from './progress-service'

type WithId = { Params: { id: string } }

/** Workspace, tasks, subtasks, checklist, coexecutors, due requests. Routes: packages/shared/src/model/api.ts. */
export const taskRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, notifier, config }) => {
  const service = new TaskService(db, notifier)
  const attention = new TaskAttentionService(db)
  const cleanup = new FileCleanupWorker(db, createStorage(config), (error) => app.log.warn(error, 'task cleanup pending'))
  const removal = new TaskRemovalService(db, () => cleanup.kick(), (error) => app.log.warn(error, 'task invalidation failed'))
  app.addHook('onClose', async () => cleanup.close())

  // The web's list is a window («Долг» 16): open tasks and those done in the last days. Set here, not by a query parameter: the
  // service worker caches this address only without a search (sw.ts). The AI assistants read the whole list through the service.
  app.get('/workspace', async (request) => service.workspace(requireActor(request), doneWindowStart(new Date())))

  // Static segments: registered before /tasks/:id, which they must not be taken for.
  app.get('/tasks/attention', async (request) => attention.page(requireActor(request), TaskAttentionPageQuery.parse(request.query)))
  app.get('/tasks/attention/summary', async (request) => attention.summary(requireActor(request)))
  app.post('/tasks/attention/ack', async (request) => attention.acknowledge(requireActor(request), TaskAttentionAckInput.parse(request.body)))
  app.get('/tasks/search', async (request) => service.search(requireActor(request), TaskSearchQuery.parse(request.query)))
  // Tasks outside the window of the list («Долг» 16): by id (links, chat matches) and the archive of done ones.
  app.post('/tasks/by-ids', async (request) => service.byIds(requireActor(request), TasksByIdsInput.parse(request.body)))
  app.get('/tasks/archive', async (request) => {
    const actor = requireActor(request)
    const raw = request.query as Record<string, unknown>
    return raw.scope === undefined
      ? service.archive(actor, TaskArchiveQuery.parse(raw))
      : service.history(actor, TaskHistoryQuery.parse(raw))
  })

  app.get<WithId>('/tasks/:id', async (request) => service.details(requireActor(request), request.params.id))
  app.get<WithId>('/tasks/:id/progress', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return getTaskProgress(db, requireActor(request), request.params.id, new Date())
  })
  app.put<WithId>('/tasks/:id/progress', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return updateTaskProgress(db, requireActor(request), request.params.id, UpdateTaskProgressInput.parse(request.body), new Date())
  })
  app.get<WithId>('/tasks/:id/attention', async (request) => attention.page(requireActor(request), TaskAttentionPageQuery.parse(request.query), request.params.id))
  app.post<WithId>('/tasks/:id/removal-preview', async (request) => removal.preview(requireActor(request), request.params.id))
  app.delete<WithId>('/tasks/:id', async (request) => removal.remove(requireActor(request), request.params.id, ConfirmTaskRemovalInput.parse(request.body).previewToken))

  app.post('/tasks', async (request, reply) => {
    const actor = requireActor(request)
    reply.code(201)
    return service.create(actor, CreateTaskInput.parse(request.body))
  })

  app.patch<WithId>('/tasks/:id', async (request) => {
    const actor = requireActor(request)
    const { expectedUpdatedAt, ...input } = UpdateTaskInput.parse(request.body)
    return service.update(actor, request.params.id, input, { expectedUpdatedAt })
  })

  app.post<WithId>('/tasks/:id/responsibles', async (request) =>
    service.addResponsibles(requireActor(request), request.params.id, AddTaskResponsiblesInput.parse(request.body)))

  app.post<WithId>('/tasks/:id/responsibles/replace', async (request) =>
    service.replaceResponsible(requireActor(request), request.params.id, ReplaceTaskResponsibleInput.parse(request.body)))

  app.post<WithId>('/tasks/:id/responsibles/remove', async (request) =>
    service.removeResponsibles(requireActor(request), request.params.id, RemoveTaskResponsiblesInput.parse(request.body)))

  app.post<WithId>('/tasks/:id/transition', async (request) => {
    const actor = requireActor(request)
    return service.transition(actor, request.params.id, TransitionInput.parse(request.body))
  })

  app.post<WithId>('/tasks/:id/review', async (request) =>
    service.review(requireActor(request), request.params.id, ReviewTaskResultInput.parse(request.body)))

  app.put<WithId>('/tasks/:id/coexecutors', async (request) => {
    const actor = requireActor(request)
    return service.setCoexecutors(actor, request.params.id, CoexecutorsInput.parse(request.body))
  })

  app.put<WithId>('/tasks/:id/observers', async (request) =>
    service.setObservers(requireActor(request), request.params.id, ObserversInput.parse(request.body)))

  app.post<WithId>('/tasks/:id/checklist', async (request, reply) => {
    const actor = requireActor(request)
    reply.code(201)
    return service.addChecklistItem(actor, request.params.id, ChecklistItemInput.parse(request.body))
  })

  app.patch<WithId>('/checklist/:id', async (request) => {
    const actor = requireActor(request)
    return service.updateChecklistItem(actor, request.params.id, ChecklistItemPatch.parse(request.body))
  })

  app.delete<WithId>('/checklist/:id', async (request, reply) => {
    await service.deleteChecklistItem(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  app.post<WithId>('/tasks/:id/due-requests', async (request, reply) => {
    const actor = requireActor(request)
    reply.code(201)
    return service.requestDueChange(actor, request.params.id, DueChangeRequestInput.parse(request.body))
  })

  app.post<WithId>('/due-requests/:id/decide', async (request) => {
    const actor = requireActor(request)
    return service.decideDueRequest(actor, request.params.id, DecideDueRequestInput.parse(request.body))
  })

  // «Горит» at the cost of another author's hot task.
  app.post<WithId>('/tasks/:id/hot-request', async (request, reply) => {
    const actor = requireActor(request)
    reply.code(201)
    return service.requestHot(actor, request.params.id, HotRequestInput.parse(request.body ?? {}))
  })

  app.post<WithId>('/hot-requests/:id/decide', async (request) => {
    const actor = requireActor(request)
    return service.decideHotRequest(actor, request.params.id, DecideHotRequestInput.parse(request.body))
  })

  app.delete<WithId>('/hot-requests/:id', async (request, reply) => {
    await service.cancelHotRequest(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  // «Напомнить»: the responsible gets a push at once.
  app.post<WithId>('/tasks/:id/ping', async (request, reply) => {
    await service.ping(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  // Acceptance.
  app.post<WithId>('/tasks/:id/seen', async (request, reply) => {
    await service.markSeen(requireActor(request), request.params.id)
    return reply.code(204).send()
  })

  app.post<WithId>('/tasks/:id/decline', async (request) => {
    const actor = requireActor(request)
    return service.decline(actor, request.params.id, DeclineTaskInput.parse(request.body))
  })
}
