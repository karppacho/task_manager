import type { CreateUserInput, UserDto } from '@task-manager/shared/model'
import { apiErrorBody } from '../api/errors'
import { ApiRequestError } from '../api/http'
import type { AccessResult, UsersAccessClient } from './usersAccessApi'
import { accessRefusal, type AccessCommand, type AccessData, type AccessRow } from './usersAccessModel'

export interface AccessDialog {
  key: number
  command: AccessCommand
  phase: 'loading' | 'confirm' | 'success' | 'blocked'
  target?: AccessRow
  busy: boolean
  error?: unknown
  result?: AccessResult
}
export interface UsersAccessState {
  context?: string
  phase: 'loading' | 'ready' | 'error' | 'forbidden'
  data?: AccessData
  error?: unknown
  dialog?: AccessDialog
  refreshError?: unknown
}
const forbidden = (error: unknown) => ['forbidden', 'unauthorized', 'actor_changed'].includes(apiErrorBody(error)?.error ?? '')
const refusal = (message: string) => new ApiRequestError(409, { error: 'conflict', message })
/** Task updates, clock ticks and profile labels do not change administrative authority. */
export const usersAccessAuthority = (viewer: UserDto) => JSON.stringify([viewer.id, viewer.role, viewer.isAdmin, viewer.disabled, [...(viewer.rights ?? [])].sort()])

/** One read generation and one mutation at a time. COMMIT refresh is independent of the lifetime of its dialog. */
export class UsersAccessFlow {
  private state: UsersAccessState = { phase: 'loading' }
  private active = false
  private generation = 0
  private readVersion = 0
  private verifiedAuthority?: string
  private session = ''
  private dialogKey = 0
  private mutating = false
  private readonly listeners = new Set<() => void>()
  constructor(private readonly client: UsersAccessClient, private readonly actorId: string, private readonly changed: () => Promise<void>, private readonly sessionStamp: () => string = () => '') {}
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private put(change: Partial<UsersAccessState>) { this.state = { ...this.state, ...change }; this.listeners.forEach(listener => listener()) }
  private current(generation: number) { return this.active && generation === this.generation && this.session === this.sessionStamp() }
  open(context = '') {
    if (this.active && this.state.context === context && this.session === this.sessionStamp()) return this.refresh()
    const ownership = this.active && this.session === this.sessionStamp() && this.state.dialog?.command.action === 'ownership'
      ? this.state.dialog : undefined
    this.active = true
    this.session = this.sessionStamp()
    this.dialogKey++
    this.put({ context, dialog: ownership, refreshError: undefined })
    return this.load()
  }
  close() { this.active = false; this.generation++; this.dialogKey++ }
  closeDialog(key?: number) {
    if (key !== undefined && this.state.dialog?.key !== key) return
    this.dialogKey++; this.put({ dialog: undefined })
  }
  private loseAccess(error: unknown) { this.generation++; this.dialogKey++; this.put({ phase: 'forbidden', data: undefined, dialog: undefined, error, refreshError: undefined }) }
  async load() {
    if (!this.active) return
    const generation = ++this.generation
    const version = ++this.readVersion
    const previousAuthority = this.verifiedAuthority
    // OwnershipSheet owns its own pending/committed state, including live owner demotion before HTTP204.
    const success = this.state.dialog?.phase === 'success' || this.state.dialog?.command.action === 'ownership'
      ? this.state.dialog : undefined
    if (!success) this.dialogKey++
    this.put({ phase: 'loading', data: undefined, error: undefined, dialog: success })
    try {
      const data = await this.client.read(this.actorId)
      if (this.current(generation) && version === this.readVersion) {
        const changedAuthority = previousAuthority && previousAuthority !== usersAccessAuthority(data.viewer)
        this.verifiedAuthority = usersAccessAuthority(data.viewer)
        this.put({ phase: 'ready', data, ...(changedAuthority && success?.command.action !== 'ownership' ? { dialog: undefined } : {}) })
      }
    } catch (error) {
      if (!this.current(generation) || version !== this.readVersion) return
      if (forbidden(error)) this.loseAccess(error)
      else this.put({ phase: 'error', data: undefined, error })
    }
  }
  /** Revalidate the registry without disposing the form or invalidating an in-flight mutation. */
  private async refresh() {
    const generation = this.generation, version = ++this.readVersion
    try {
      const data = await this.client.read(this.actorId)
      if (!this.current(generation) || version !== this.readVersion) return
      const authority = usersAccessAuthority(data.viewer)
      const changedAuthority = this.verifiedAuthority !== undefined && authority !== this.verifiedAuthority
      this.verifiedAuthority = authority
      if (changedAuthority) {
        this.generation++; this.dialogKey++
        // The separate ownership flow must retain its own pending/committed transfer after live demotion.
        this.put({ dialog: this.state.dialog?.command.action === 'ownership' && !data.viewer.disabled ? this.state.dialog : undefined })
      }
      this.put({ phase: 'ready', data, error: undefined, refreshError: undefined })
    } catch (error) {
      if (!this.current(generation) || version !== this.readVersion) return
      if (forbidden(error)) this.loseAccess(error)
      else if (this.state.data) this.put({ refreshError: error })
      else this.put({ phase: 'error', error })
    }
  }
  async prepare(command: AccessCommand) {
    if (!this.active || this.mutating) return
    const key = ++this.dialogKey, generation = this.generation
    this.put({ dialog: { key, command, phase: 'loading', busy: true } })
    try {
      const data = await this.client.read(this.actorId)
      if (!this.current(generation) || key !== this.dialogKey) return
      this.put({ phase: 'ready', data })
      const message = accessRefusal(data, command)
      if (message) throw refusal(message)
      this.put({ dialog: { key, command, target: data.rows.find(row => row.user.id === command.userId), phase: 'confirm', busy: false } })
    } catch (error) {
      if (!this.current(generation) || key !== this.dialogKey) return
      if (forbidden(error)) this.loseAccess(error)
      else this.put({ dialog: { key, command, phase: 'blocked', busy: false, error } })
    }
  }
  async execute(key: number, input?: CreateUserInput): Promise<AccessResult> {
    const dialog = this.state.dialog
    if (!this.active || this.mutating || !dialog || dialog.key !== key || dialog.phase !== 'confirm') throw refusal('Действие уже выполняется или окно устарело.')
    this.mutating = true
    this.put({ dialog: { ...dialog, busy: true, error: undefined }, refreshError: undefined })
    const generation = this.generation
    let result: AccessResult
    try {
      const data = await this.client.read(this.actorId)
      if (!this.current(generation) || key !== this.dialogKey) throw refusal('Окно закрыто или данные изменились. Повторите проверку.')
      const message = accessRefusal(data, dialog.command)
      if (message) throw refusal(message)
      if (input?.isAdmin && data.viewer.role !== 'owner') throw new ApiRequestError(403, { error: 'forbidden', message: 'Назначать администраторов может только собственник.' })
      this.put({ data })
      result = await this.client.execute(dialog.command, input)
    } catch (error) {
      this.mutating = false
      if (this.current(generation) && key === this.dialogKey) {
        if (forbidden(error)) this.loseAccess(error)
        else this.put({ dialog: { ...dialog, target: undefined, phase: 'blocked', busy: false, error } })
      }
      throw error
    }
    if (this.current(generation) && key === this.dialogKey) this.put({ dialog: { ...dialog, phase: 'success', busy: true, result } })
    // Even a closed dialog or disposed page must refresh workspace after a successful mutation.
    try {
      await this.changed()
    } catch (error) {
      if (this.active) this.put({ refreshError: error })
    }
    this.mutating = false
    if (this.active) {
      const success = this.state.dialog
      if (success?.key === key && success.phase === 'success') this.put({ dialog: { ...success, busy: false } })
      await this.load()
    }
    return result
  }
  async changedExternally() {
    try {
      await this.changed()
      if (this.active) { this.put({ refreshError: undefined }); await this.load() }
    } catch (error) {
      if (this.active) this.put({ refreshError: error })
      throw error
    }
  }
}
