import type { ConfirmOwnershipInput, OwnershipPreviewDto, UserDto } from '@task-manager/shared/model'
import { apiErrorBody } from '../api/errors'

export interface OwnershipContext { viewer: UserDto; users: UserDto[]; signInSet: boolean }
export interface OwnershipClient {
  context(): Promise<OwnershipContext>
  preview(targetUserId: string): Promise<OwnershipPreviewDto>
  confirm(input: ConfirmOwnershipInput): Promise<void>
}
export interface OwnershipIssue { kind: 'code' | 'stale' | 'forbidden' | 'no2fa' | 'unavailable' | 'conflict' | 'refresh'; message: string }
export interface OwnershipState {
  phase: 'loading' | 'select' | 'review' | 'confirm' | 'blocked' | 'success'
  targetId: string
  context?: OwnershipContext
  preview?: OwnershipPreviewDto
  issue?: OwnershipIssue
  busy: boolean
  committed: boolean
}
export function mayOfferOwnership(viewer: UserDto, target: UserDto): boolean {
  return viewer.role === 'owner' && !viewer.disabled && !target.disabled && viewer.id !== target.id && target.role !== 'owner'
}
export function ownershipIssue(error: unknown): OwnershipIssue {
  const body = apiErrorBody(error)
  if (body?.error === 'invalid_code') return { kind: 'code', message: 'Неверный код. Проверьте его и попробуйте ещё раз.' }
  if (body?.error === 'throttled') return { kind: 'code', message: `Слишком много попыток. Повторите позже${body.retryAfterMs ? `, не раньше чем через ${Math.ceil(body.retryAfterMs / 1000)} сек.` : '.'}` }
  if (body?.error === 'stale_preview' || body?.error === 'actor_changed') return { kind: 'stale', message: 'Структура или полномочия изменились. Обновите проверку и ещё раз проверьте дерево.' }
  if (body?.error === 'forbidden' && body.message?.includes('двухфактор')) return { kind: 'no2fa', message: 'Сначала настройте вход с двухфакторной проверкой в своём профиле, затем вернитесь к передаче.' }
  if (body?.error === 'forbidden' || body?.error === 'unauthorized') return { kind: 'forbidden', message: 'Подтверждение недоступно. Нужна действующая сессия текущего собственника.' }
  if (body?.error === 'unit_head_conflict') return { kind: 'conflict', message: 'Передача нарушит структуру отделов. Обновите проверку, чтобы увидеть актуальные конфликты.' }
  if (body?.error === 'not_found' || body?.error === 'conflict') return { kind: 'unavailable', message: body.message ?? 'Получатель недоступен. Выберите другого активного сотрудника.' }
  return { kind: 'unavailable', message: 'Не удалось подтвердить результат. Сервис временно недоступен. Обновите проверку перед повторной попыткой.' }
}

/** One modal owns its request generation. Neither an old recipient nor a closed modal can publish a late response. */
export class OwnershipFlow {
  private state: OwnershipState
  private generation = 0
  private active = false
  private mutationPending = false
  private committed = false
  private readonly listeners = new Set<() => void>()
  constructor(private readonly client: OwnershipClient, targetId: string, private readonly afterCommit: () => Promise<void>) {
    this.state = { phase: 'loading', targetId, busy: false, committed: false }
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private put(change: Partial<OwnershipState>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach(listener => listener())
  }
  private current(generation: number) { return this.active && generation === this.generation }
  open() { this.active = true; return this.load(this.state.targetId) }
  close() { this.active = false; this.generation++ }
  observeViewer(viewer: UserDto) {
    if (this.state.committed || !this.active) return
    if (viewer.disabled || viewer.role !== 'owner' || this.state.context && viewer.id !== this.state.context.viewer.id) {
      // Our COMMIT can reach the directory/live channel before its HTTP204. Only that response decides this request.
      if (this.mutationPending && !viewer.disabled && viewer.id === this.state.context?.viewer.id) return
      this.generation++
      this.put({ phase: 'blocked', busy: false, context: undefined, preview: undefined, issue: { kind: 'forbidden', message: 'Роль или сессия изменились. Проверьте свои актуальные полномочия.' } })
    }
  }
  select() {
    if (!this.active || this.state.busy || this.mutationPending || this.committed || this.state.issue?.kind === 'forbidden') return
    this.generation++
    this.put({ phase: 'select', preview: undefined, issue: undefined })
  }
  async load(targetId = this.state.targetId) {
    if (!this.active || this.committed || this.mutationPending) return
    const generation = ++this.generation
    this.put({ phase: 'loading', targetId, busy: true, preview: undefined, issue: undefined, context: undefined })
    try {
      const context = await this.client.context()
      if (!this.current(generation)) return
      const target = context.users.find(user => user.id === targetId)
      if (context.viewer.role !== 'owner' || context.viewer.disabled) {
        this.put({ phase: 'blocked', busy: false, issue: { kind: 'forbidden', message: 'Передача доступна только действующему собственнику.' } }); return
      }
      if (!target || !mayOfferOwnership(context.viewer, target)) {
        this.put({ context, phase: 'blocked', busy: false, issue: { kind: 'unavailable', message: 'Получатель недоступен. Выберите другого активного сотрудника.' } }); return
      }
      this.put({ context })
      const preview = await this.client.preview(targetId)
      if (!this.current(generation)) return
      if (preview.newOwner.id !== targetId || preview.oldOwner.id !== context.viewer.id || !preview.treeSnapshot) throw new Error('Incomplete or changed ownership preview')
      this.put({ context, preview, phase: 'review', busy: false })
    } catch (error) {
      if (this.current(generation)) this.put({ phase: 'blocked', busy: false, preview: undefined, issue: ownershipIssue(error) })
    }
  }
  continue() {
    if (!this.active || this.state.busy || this.committed || !this.state.preview?.canConfirm || this.state.phase !== 'review') return
    if (!this.state.context?.signInSet) {
      this.put({ phase: 'blocked', preview: undefined, issue: { kind: 'no2fa', message: 'Сначала настройте вход с двухфакторной проверкой в своём профиле, затем вернитесь к передаче.' } }); return
    }
    this.put({ phase: 'confirm', issue: undefined })
  }
  back() { if (!this.state.busy && this.state.phase === 'confirm') this.put({ phase: 'review', issue: undefined }) }
  async confirm(factor: { code?: string; recoveryCode?: string }) {
    const preview = this.state.preview
    if (!this.active || this.state.busy || this.mutationPending || this.committed || this.state.phase !== 'confirm' || !preview?.canConfirm) return
    if (Boolean(factor.code) === Boolean(factor.recoveryCode) || factor.code && !/^\d{6}$/.test(factor.code) || factor.recoveryCode && factor.recoveryCode.trim().length > 64) return
    const generation = this.generation
    this.mutationPending = true
    this.put({ busy: true, issue: undefined })
    try {
      await this.client.confirm({ targetUserId: preview.newOwner.id, previewToken: preview.previewToken, ...factor })
    } catch (error) {
      this.mutationPending = false
      if (!this.current(generation)) return
      const issue = ownershipIssue(error)
      this.put({ busy: false, issue, phase: issue.kind === 'code' ? 'confirm' : 'blocked', preview: issue.kind === 'code' ? preview : undefined })
      return
    }
    this.committed = true
    // COMMIT is final: a later refresh failure must never offer the mutation again.
    if (this.current(generation)) this.put({ committed: true, phase: 'success', busy: true })
    await this.refresh(generation)
    this.mutationPending = false
  }
  private async refresh(generation: number) {
    try {
      await this.afterCommit()
      if (!this.current(generation)) return // Refresh side effect is mandatory after COMMIT; a closed modal must not publish its UI.
      const context = await this.client.context()
      if (this.current(generation)) this.put({ context, busy: false, issue: undefined })
    } catch {
      if (this.current(generation)) this.put({ busy: false, issue: { kind: 'refresh', message: 'Роль передана. Не удалось обновить данные; повторите только обновление.' } })
    }
  }
  async refreshCommitted() {
    if (!this.active || !this.state.committed || this.state.busy) return
    this.put({ busy: true, issue: undefined })
    await this.refresh(this.generation)
  }
}
