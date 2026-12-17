import type {
  AcceptInviteInput,
  AcceptInviteResponse,
  AddTaskResponsiblesInput,
  ChangePasswordInput,
  ChecklistItemDto,
  ChecklistItemInput,
  ChecklistItemPatch,
  CoexecutorsInput,
  CreateTaskInput,
  DecideDueRequestInput,
  DirectoryResponse,
  DueChangeRequestInput,
  DueRequestDto,
  InviteInfo,
  InviteLinkResponse,
  LoginInput,
  LoginResponse,
  MeResponse,
  PasswordLinkInfo,
  Task,
  TaskArchivePage,
  TaskArchiveQuery,
  TaskHistoryQuery,
  TaskHistoryPage,
  TaskDetailsDto,
  TaskAttentionSummary,
  TaskAttentionPage,
  TaskAttentionAckResponse,
  RemoveTaskResponsiblesInput,
  ReplaceTaskResponsibleInput,
  ReviewTaskResultInput,
  ObserversInput,
  TaskRemovalPreviewDto,
  TaskRemovalReceiptDto,
  TasksResponse,
  TransitionInput,
  UpdateTaskInput,
  UserDto,
  VerifyInput,
  WorkspaceDto,
} from '@task-manager/shared/model'
import { request } from './http'
import { analyticsQueryOf, type PeriodSelection, type RatingRangeDto } from '@task-manager/shared/model'
import { upgradeWorkspace } from '../structure/model'

const seg = encodeURIComponent

/** Every route of packages/shared/src/model/api.ts, one method each. */
export const serverApi = {
  // Auth & invites
  me: () => request<MeResponse>('GET', '/auth/me'),
  login: (input: LoginInput) => request<LoginResponse>('POST', '/auth/login', input),
  verify: (input: VerifyInput) => request<MeResponse>('POST', '/auth/verify', input),
  logout: (signal?: AbortSignal) => request<void>('POST', '/auth/logout', undefined, { signal }),
  logoutAll: (signal?: AbortSignal) => request<void>('POST', '/auth/logout-all', undefined, { signal }),
  invite: (token: string) => request<InviteInfo>('GET', `/invites/${seg(token)}`),
  acceptInvite: (token: string, input: AcceptInviteInput) =>
    request<AcceptInviteResponse>('POST', `/invites/${seg(token)}/accept`, input),
  // The link of «Новый пароль»: whose it is, and the new password with the code from the app (signs this device in).
  passwordLink: (token: string) => request<PasswordLinkInfo>('GET', `/auth/password/${seg(token)}`),
  changePassword: (token: string, input: ChangePasswordInput) => request<MeResponse>('POST', `/auth/password/${seg(token)}`, input),

  // Users & directory
  directory: () => request<DirectoryResponse>('GET', '/directory'),

  // Tasks
  loadWorkspace: async () => upgradeWorkspace(await request<WorkspaceDto>('GET', '/workspace')),
  // Outside the window of the list («Долг» 16): tasks by id (links, chat matches) and pages of the archive.
  tasksByIds: (ids: string[]) => request<TasksResponse>('POST', '/tasks/by-ids', { ids }),
  archive: (query: Partial<TaskArchiveQuery>) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    const search = params.toString()
    return request<TaskArchivePage>('GET', `/tasks/archive${search ? `?${search}` : ''}`)
  },
  taskDetails: (taskId: string) => request<TaskDetailsDto>('GET', `/tasks/${seg(taskId)}`),
  history: (query: Partial<TaskHistoryQuery>, signal?: AbortSignal) => {
    const params = new URLSearchParams({ scope: 'all' })
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    return request<TaskHistoryPage>('GET', `/tasks/archive?${params}`, undefined, { signal })
  },
  attentionSummary: () => request<TaskAttentionSummary>('GET', '/tasks/attention/summary'),
  taskAttention: (taskId: string, before?: string) => request<TaskAttentionPage>('GET', `/tasks/${seg(taskId)}/attention?limit=3${before ? `&before=${seg(before)}` : ''}`),
  acknowledgeAttention: (eventIds: string[]) => request<TaskAttentionAckResponse>('POST', '/tasks/attention/ack', { eventIds }),
  removalPreview: (taskId: string) => request<TaskRemovalPreviewDto>('POST', `/tasks/${seg(taskId)}/removal-preview`),
  removeTask: (taskId: string, previewToken: string) => request<TaskRemovalReceiptDto>('DELETE', `/tasks/${seg(taskId)}`, { previewToken }),
  createTask: (input: CreateTaskInput) => request<Task>('POST', '/tasks', input),
  updateTask: (taskId: string, input: UpdateTaskInput) => request<Task>('PATCH', `/tasks/${seg(taskId)}`, input),
  addResponsibles: (taskId: string, input: AddTaskResponsiblesInput) =>
    request<Task>('POST', `/tasks/${seg(taskId)}/responsibles`, input),
  replaceResponsible: (taskId: string, input: ReplaceTaskResponsibleInput) =>
    request<Task>('POST', `/tasks/${seg(taskId)}/responsibles/replace`, input),
  removeResponsibles: (taskId: string, input: RemoveTaskResponsiblesInput) =>
    request<Task>('POST', `/tasks/${seg(taskId)}/responsibles/remove`, input),
  transition: (taskId: string, input: TransitionInput) => request<Task>('POST', `/tasks/${seg(taskId)}/transition`, input),
  reviewTaskResult: (taskId: string, input: ReviewTaskResultInput) => request<Task>('POST', `/tasks/${seg(taskId)}/review`, input),
  setObservers: (taskId: string, input: ObserversInput) => request<Task>('PUT', `/tasks/${seg(taskId)}/observers`, input),
  setCoexecutors: (taskId: string, input: CoexecutorsInput) =>
    request<Task>('PUT', `/tasks/${seg(taskId)}/coexecutors`, input),
  addChecklistItem: (taskId: string, input: ChecklistItemInput) =>
    request<ChecklistItemDto>('POST', `/tasks/${seg(taskId)}/checklist`, input),
  updateChecklistItem: (itemId: string, patch: ChecklistItemPatch) =>
    request<ChecklistItemDto>('PATCH', `/checklist/${seg(itemId)}`, patch),
  deleteChecklistItem: (itemId: string) => request<void>('DELETE', `/checklist/${seg(itemId)}`),
  requestDueChange: (taskId: string, input: DueChangeRequestInput) =>
    request<DueRequestDto>('POST', `/tasks/${seg(taskId)}/due-requests`, input),
  decideDueRequest: (requestId: string, input: DecideDueRequestInput) =>
    request<TaskDetailsDto>('POST', `/due-requests/${seg(requestId)}/decide`, input),
}

// ---------- Task attachments ----------
// Imports kept with this block (hoisted by the module system) so it can be appended as a unit.
import { AUTH_NOT_EXECUTED_HEADER, type AttachmentDto } from '@task-manager/shared/model'
import { ApiRequestError, isApiError, parseApiAnswer, parseJson } from './http'
import { endSession, isCurrentSession, sessionCredentialRevision, sessionEnded, sessionEpoch, sessionRevision, synchronizeSession } from '../pwa/session'
import { SESSION_EPOCH_HEADER, SESSION_STALE_HEADER } from '../pwa/shared'
import { authPaused } from '../pwa/authPause'
import { nativePrivateDispatch, refreshSession } from '../pwa/sessionTransport'
import { AUTH_RECOVERY_HEADER, REPLAYABLE_BODY_HEADER, canRepeatAfter401, isAuthFailure, recoveryUnavailable } from '../pwa/cookieExchange'

export interface UploadOptions {
  /** Bytes sent so far and the request body size; fires as the browser streams the file. */
  onProgress?: (loaded: number, total: number) => void
  signal?: AbortSignal
  /** Idempotency id of one task-attachment selection, preserved when that selection is retried. */
  uploadId?: string
}

/**
 * Multipart upload through XMLHttpRequest: fetch has no upload progress. Same-origin cookies go
 * along by default. Rejects with ApiRequestError like `request`, or a DOMException on abort.
 */
async function uploadFile(path: string, file: File, options: UploadOptions = {}): Promise<AttachmentDto> {
  await synchronizeSession()
  const revision = sessionRevision()
  const epoch = sessionEpoch()
  if (sessionEnded()) return Promise.reject(new ApiRequestError(401, { error: 'unauthorized' }))
  if (authPaused(epoch)) throw new ApiRequestError(503, { error: 'internal', message: 'Обновляется вход. Повторите запрос.' })
  const credentialRevision = await sessionCredentialRevision(epoch)
  if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
  const send = (): Promise<Response> => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const abort = () => xhr.abort()
    const done = () => options.signal?.removeEventListener('abort', abort)
    xhr.open('POST', `/api${path}`)
    xhr.setRequestHeader('Accept', 'application/json')
    xhr.setRequestHeader(REPLAYABLE_BODY_HEADER, '1')
    if (epoch) xhr.setRequestHeader(SESSION_EPOCH_HEADER, epoch)
    if (options.uploadId && /^\/tasks\/[^/]+\/attachments$/.test(path)) xhr.setRequestHeader('X-Upload-Id', options.uploadId)
    xhr.responseType = 'text'
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded, event.total)
    }
    xhr.onload = () => {
      done()
      const headers = new Headers()
      for (const line of (xhr.getAllResponseHeaders?.() ?? '').trim().split(/[\r\n]+/)) {
        const colon = line.indexOf(':')
        if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
      }
      for (const key of ['Content-Type', SESSION_STALE_HEADER, AUTH_RECOVERY_HEADER, AUTH_NOT_EXECUTED_HEADER]) {
        const value = xhr.getResponseHeader(key)
        if (value) headers.set(key, value)
      }
      resolve(new Response([204, 205, 304].includes(xhr.status) ? null : xhr.responseText, { status: xhr.status, headers }))
    }
    xhr.onerror = () => {
      done()
      reject(new TypeError('Network error'))
    }
    xhr.onabort = () => {
      done()
      reject(new DOMException('Upload aborted', 'AbortError'))
    }
    if (options.signal?.aborted) return reject(new DOMException('Upload aborted', 'AbortError'))
    options.signal?.addEventListener('abort', abort)
    const form = new FormData()
    form.append('file', file, file.name)
    void nativePrivateDispatch(epoch, () => {
      if (options.signal?.aborted) throw new DOMException('Upload aborted', 'AbortError')
      xhr.send(form)
    }).then((started) => {
      if (!started) { done(); reject(new ApiRequestError(503, { error: 'internal', message: 'Обновляется вход. Повторите запрос.' })) }
    }, (error: unknown) => { done(); reject(error) })
  })
  let response = await send()
  if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
  await sessionCredentialRevision(epoch)
  if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
  if (response.status === 401 && !response.headers.has(SESSION_STALE_HEADER) && !response.headers.has(AUTH_RECOVERY_HEADER)) {
    const refreshed = await refreshSession(epoch, credentialRevision, options.signal)
    if (!refreshed.ok) response = refreshed
    else {
      if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
      const headers = new Headers()
      if (options.uploadId) headers.set('X-Upload-Id', options.uploadId)
      const replay = new Request(new URL(`/api${path}`, location.origin), { method: 'POST', headers, signal: options.signal })
      if (canRepeatAfter401(replay, response)) response = await send()
      else response.headers.set(AUTH_RECOVERY_HEADER, 'not-repeated')
    }
  }
  if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
  await sessionCredentialRevision(epoch)
  if (response.status === 401 && !response.headers.has(SESSION_STALE_HEADER) && response.headers.get(AUTH_RECOVERY_HEADER) !== 'not-repeated') {
    if (await isAuthFailure(response)) { if (isCurrentSession(revision)) endSession(true, true, epoch) }
    else response = recoveryUnavailable()
  }
  if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
  const text = await response.text()
  if (response.status === 413 && !isApiError(parseJson(text))) throw new ApiRequestError(413, { error: 'validation', message: 'Файл больше 25 МБ' })
  return parseApiAnswer(response.status, response.headers.get('Content-Type'), text) as AttachmentDto
}

/** /api/tasks/:id/attachments and /api/attachments/:id (see packages/shared/src/model/api.ts). */
export const attachmentApi = {
  list: (taskId: string) => request<AttachmentDto[]>('GET', `/tasks/${seg(taskId)}/attachments`),
  upload: (taskId: string, file: File, options?: UploadOptions) => uploadFile(`/tasks/${seg(taskId)}/attachments`, file, options),
  remove: (attachmentId: string) => request<void>('DELETE', `/attachments/${seg(attachmentId)}`),
}

// ---------- Web push ----------
import type { PushPublicKeyResponse, PushSubscriptionInput, PushTestResponse, PushUnsubscribeInput } from '@task-manager/shared/model'

/** /api/push/* (see packages/shared/src/model/api.ts). */
export const pushApi = {
  publicKey: () => request<PushPublicKeyResponse>('GET', '/push/public-key'),
  subscribe: (input: PushSubscriptionInput) => request<void>('POST', '/push/subscriptions', input),
  unsubscribe: (input: PushUnsubscribeInput) => request<void>('DELETE', '/push/subscriptions', input),
  sendTest: () => request<PushTestResponse>('POST', '/push/test'),
}

// ---------- Chats ----------
import type { ChatKey, MessageDto, MessageInput, MessagesPage, UnreadDto } from '@task-manager/shared/model'

/** /api/chats/* and /api/messages/* (see packages/shared/src/model/api.ts); live events come over /api/ws. */
export const chatApi = {
  /** Newest first; pass the previous page's `nextBefore` as `before` for older messages. */
  messages: (chatKey: ChatKey, before?: string | null, limit?: number, readVersion?: number) => {
    const query = new URLSearchParams()
    if (before) query.set('before', before)
    if (limit) query.set('limit', String(limit))
    const qs = query.toString()
    return request<MessagesPage>('GET', `/chats/${seg(chatKey)}/messages${qs ? `?${qs}` : ''}`, undefined, { readVersion })
  },
  post: (chatKey: ChatKey, input: MessageInput) => request<MessageDto>('POST', `/chats/${seg(chatKey)}/messages`, input),
  edit: (messageId: string, input: MessageInput) => request<MessageDto>('PATCH', `/messages/${seg(messageId)}`, input),
  remove: (messageId: string) => request<void>('DELETE', `/messages/${seg(messageId)}`),
  markRead: (chatKey: ChatKey) => request<void>('POST', `/chats/${seg(chatKey)}/read`),
  unread: () => request<UnreadDto>('GET', '/chats/unread'),
}

// ---------- Notifications ----------
import type {
  NotificationPrefDto,
  NotificationPrefInput,
  NotificationsPage,
  ReadNotificationsInput,
  UnreadNotificationsDto,
} from '@task-manager/shared/model'

/** /api/notifications/* (see packages/shared/src/model/api.ts); `notifications.changed` comes over /api/ws. */
export const notificationApi = {
  /** Newest first; pass the previous page's `nextBefore` as `before` for older items. */
  page: (before?: string | null, limit = 30) => {
    const query = new URLSearchParams({ limit: String(limit) })
    if (before) query.set('before', before)
    return request<NotificationsPage>('GET', `/notifications?${query}`)
  },
  unread: () => request<UnreadNotificationsDto>('GET', '/notifications/unread'),
  read: (input: ReadNotificationsInput = {}) => request<void>('POST', '/notifications/read', input),
  prefs: () => request<NotificationPrefDto[]>('GET', '/notifications/prefs'),
  setPref: (input: NotificationPrefInput) => request<NotificationPrefDto>('PUT', '/notifications/prefs', input),
}

// ---------- People (stage 1P) ----------
import type {
  CreateUserInput as InviteInput,
  CreateUserResponse as InviteResponse,
  DeclineTaskInput,
  EmployeeCardDto,
  UpdateMyContactsInput,
  UpdateUserInput as PersonPatch,
} from '@task-manager/shared/model'

/** /api/users/* (see packages/shared/src/model/api.ts); access rules. */
export const peopleApi = {
  card: (userId: string) => request<EmployeeCardDto>('GET', `/users/${seg(userId)}`),
  invite: (input: InviteInput) => request<InviteResponse>('POST', '/users', input),
  update: (userId: string, input: PersonPatch) => request<UserDto>('PATCH', `/users/${seg(userId)}`, input),
  updateMyContacts: (input: UpdateMyContactsInput) => request<UserDto>('PATCH', '/users/me', input),
  reinvite: (userId: string) => request<InviteLinkResponse>('POST', `/users/${seg(userId)}/invite`),
  /** «Новый пароль»: a one-time link for someone who forgot the password (administrators and the owner). */
  passwordLink: (userId: string) => request<InviteLinkResponse>('POST', `/users/${seg(userId)}/password-link`),
  disable: (userId: string) => request<UserDto>('POST', `/users/${seg(userId)}/disable`),
}

// ---------- Task acceptance (stage 1T) ----------

/** «Увидел», «Отказаться»; taking into work is serverApi.transition({ to: 'in_progress' }). */
export const acceptanceApi = {
  seen: (taskId: string) => request<void>('POST', `/tasks/${seg(taskId)}/seen`),
  decline: (taskId: string, input: DeclineTaskInput) => request<Task>('POST', `/tasks/${seg(taskId)}/decline`, input),
}

// ---------- Stage 4: show to the owner ----------
import type {
  AiConnectionDto,
  OAuthDecisionInput,
  OAuthDecisionResponse,
  OAuthRequestDto,
  RatingDto,
  RatingQuery,
  TaskSearchResponse,
} from '@task-manager/shared/model'

/** «Напомнить» and search in task chats (stage 4T). */
export const taskExtrasApi = {
  /** 409 'conflict' with a message while the cooldown lasts. */
  ping: (taskId: string) => request<void>('POST', `/tasks/${seg(taskId)}/ping`),
  search: (q: string, filters: { employeeDivisionId?: string; taskDivisionId?: string; taskDivisionScope?: 'company' | 'unspecified'; includeCompany?: boolean } = {}) => {
    const params = new URLSearchParams({ q })
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) params.set(key, String(value))
    return request<TaskSearchResponse>('GET', `/tasks/search?${params}`)
  },
}

/** Photo (stage 4P); the schedule goes through peopleApi.updateMyContacts / update. */
export const avatarApi = {
  /** A ready square JPEG/PNG/WebP (the client crops and shrinks it first). */
  upload: (image: Blob, fileName = 'avatar.jpg') => {
    const form = new FormData()
    form.append('file', image, fileName)
    return request<UserDto>('PUT', '/users/me/avatar', form)
  },
  remove: () => request<UserDto>('DELETE', '/users/me/avatar'),
}

/** Rating table (stage 4R). */
export const ratingApi = {
  forPeriod: (selection: PeriodSelection, signal?: AbortSignal): Promise<RatingRangeDto> => {
    if (import.meta.env.VITE_DEMO === '1') return import('../pulse/demo').then(({ demoRating }) => demoRating(selection, new Date()))
    const params = new URLSearchParams(analyticsQueryOf(selection))
    return request<RatingRangeDto>('GET', `/rating?${params}`, undefined, { signal })
  },
  get: (query: Partial<RatingQuery> = {}) => {
    const params = new URLSearchParams()
    if (query.period) params.set('period', query.period)
    if (query.at) params.set('at', query.at)
    const qs = params.toString()
    return request<RatingDto>('GET', `/rating${qs ? `?${qs}` : ''}`)
  },
}

/** AI assistants over MCP (stage 4M). */
export const aiApi = {
  connections: () => request<AiConnectionDto[]>('GET', '/ai-connections'),
  disconnect: (id: string) => request<void>('DELETE', `/ai-connections/${seg(id)}`),
  oauthRequest: (id: string) => request<OAuthRequestDto>('GET', `/oauth/requests/${seg(id)}`),
  decide: (id: string, input: OAuthDecisionInput) =>
    request<OAuthDecisionResponse>('POST', `/oauth/requests/${seg(id)}/decision`, input),
}

// ---------- Stage 4.5: group and direct chats, chat files, colleague poll ----------
import type {
  AddChatMembersInput,
  ChatDto,
  ColleaguePollResponse,
  CreateGroupChatInput,
  DecideHotRequestInput,
  HotRequestDto,
  HotRequestInput,
  UpdateChatInput,
} from '@task-manager/shared/model'

/** /api/chats (groups and direct chats); their messages go through chatApi with the chat id as the key. */
export const groupChatApi = {
  list: () => request<ChatDto[]>('GET', '/chats'),
  get: (chatId: string) => request<ChatDto>('GET', `/chats/${seg(chatId)}`),
  create: (input: CreateGroupChatInput) => request<ChatDto>('POST', '/chats', input),
  /** Finds or creates the one direct chat with this person. */
  direct: (userId: string) => request<ChatDto>('POST', '/chats/direct', { userId }),
  rename: (chatId: string, input: UpdateChatInput) => request<ChatDto>('PATCH', `/chats/${seg(chatId)}`, input),
  addMembers: (chatId: string, input: AddChatMembersInput) => request<ChatDto>('POST', `/chats/${seg(chatId)}/members`, input),
  /** Someone else: remove them; one's own id: leave. */
  removeMember: (chatId: string, userId: string) => request<void>('DELETE', `/chats/${seg(chatId)}/members/${seg(userId)}`),
  close: (chatId: string) => request<ChatDto>('POST', `/chats/${seg(chatId)}/close`),
  reopen: (chatId: string) => request<ChatDto>('POST', `/chats/${seg(chatId)}/reopen`),
  remove: (chatId: string) => request<void>('DELETE', `/chats/${seg(chatId)}`),
  /** Admins. */
  deleted: () => request<ChatDto[]>('GET', '/chats/deleted'),
  restore: (chatId: string) => request<ChatDto>('POST', `/chats/${seg(chatId)}/restore`),
}

/** A file for the next message of a chat; send its id with chatApi.post(…, { attachmentIds }). */
export const chatFileApi = {
  upload: (chatKey: ChatKey, file: File, options?: UploadOptions) => uploadFile(`/chats/${seg(chatKey)}/files`, file, options),
}

/** Asking another author to give up «Горит» (stage 4.5 H3). */
export const hotRequestApi = {
  ask: (taskId: string, input: HotRequestInput = {}) => request<HotRequestDto>('POST', `/tasks/${seg(taskId)}/hot-request`, input),
  decide: (requestId: string, input: DecideHotRequestInput) =>
    request<HotRequestDto>('POST', `/hot-requests/${seg(requestId)}/decide`, input),
  cancel: (requestId: string) => request<void>('DELETE', `/hot-requests/${seg(requestId)}`),
}

/** Wednesday's colleague poll on the «Рейтинг» page. */
export const pollApi = {
  get: () => request<ColleaguePollResponse>('GET', '/rating/poll'),
  vote: (candidateId: string) => request<ColleaguePollResponse>('POST', '/rating/poll/vote', { candidateId }),
}
