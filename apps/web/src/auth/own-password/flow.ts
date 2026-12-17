import { apiErrorBody, FormError } from '../../api/errors'
import { SessionUpdateRequiredError } from '../../api/http'
import { factorProblem } from '../recovery/flow'
import type { Factor } from '../recovery/api'
import { confirmedOwnPasswordChanged, type OwnPasswordClient, type OwnPasswordStatus } from './api'

export interface OwnPasswordIssue {
  kind: 'auth' | 'forbidden' | 'password' | 'code' | 'validation' | 'throttled' | 'unavailable' | 'uncertain'
  message: string
  retryAt?: number
}
export interface OwnPasswordState {
  generation: number
  phase: 'loading' | 'form' | 'forbidden' | 'failed' | 'login' | 'done'
  busy: boolean
  status?: OwnPasswordStatus
  login?: string
  issue?: OwnPasswordIssue
}
export interface OwnPasswordValues {
  currentPassword: string
  newPassword: string
  repeatPassword: string
  factor?: Factor
}
const authIssue = (): OwnPasswordIssue => ({ kind: 'auth', message: 'Сессия изменилась или завершилась. Войдите снова.' })
const unknownIssue = (): OwnPasswordIssue => ({ kind: 'uncertain', message: 'Результат смены пароля не удалось подтвердить. Попробуйте войти с новым паролем; если он не подходит — с прежним. При затруднениях обратитесь к администратору.' })
export function ownPasswordProblem(password: string, repeat: string, login: string): string | null {
  const length = [...password].length
  if (length < 10 || length > 256) return 'Пароль должен содержать от 10 до 256 символов.'
  if (password.trim().toLowerCase() === login.trim().toLowerCase()) return 'Пароль не должен совпадать с логином.'
  return password === repeat ? null : 'Пароли не совпадают.'
}
function issueFor(error: unknown): OwnPasswordIssue {
  if (error instanceof SessionUpdateRequiredError) return { kind: 'unavailable', message: error.message }
  if (error instanceof FormError) return { kind: 'validation', message: error.message }
  const body = apiErrorBody(error)
  switch (body?.error) {
    case 'invalid_credentials': return { kind: 'password', message: 'Неверный текущий пароль. Проверьте его и попробуйте ещё раз.' }
    case 'invalid_code': return { kind: 'code', message: 'Неверный код. Проверьте его и попробуйте ещё раз.' }
    case 'validation': case 'weak_password': return { kind: 'validation', message: 'Проверьте поля. Новый пароль: от 10 до 256 символов, не совпадает с логином.' }
    case 'unauthorized': case 'actor_changed': return authIssue()
    case 'forbidden': return { kind: 'forbidden', message: 'Текущий пароль не установлен. Обратитесь к администратору.' }
    case 'throttled': return { kind: 'throttled', message: 'Слишком много попыток. Повторите позже.', retryAt: typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs) && body.retryAfterMs > 0 ? Date.now() + body.retryAfterMs : undefined }
    case 'unavailable': return { kind: 'unavailable', message: 'Проверка личности временно недоступна. Обратитесь к администратору.' }
    default: return unknownIssue()
  }
}

/** Owns no password/code drafts. UI must clear its private fields whenever generation changes or phase leaves form. */
export class OwnPasswordFlow {
  private state: OwnPasswordState = { generation: 0, phase: 'loading', busy: false }
  private readonly listeners = new Set<() => void>()
  private active = false
  private pending = false
  private stamp = ''
  private epoch = ''
  private unwatch?: () => void
  constructor(private readonly client: OwnPasswordClient, private readonly userId: string, private readonly onRequireSignIn: (reason: 'password-changed') => void) {}
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private put(change: Partial<OwnPasswordState>) { this.state = { ...this.state, ...change }; this.listeners.forEach(listener => listener()) }
  private fresh(generation: number, stamp = this.stamp, epoch = this.epoch) {
    if (!this.active || this.state.generation !== generation) return false
    if (this.client.stamp() !== stamp || this.client.epoch() !== epoch) { this.boundary(); return false }
    return true
  }
  private boundary() {
    this.put({ generation: this.state.generation + 1, phase: 'login', busy: false, status: undefined, login: undefined, issue: authIssue() })
  }
  open() {
    this.active = true
    this.unwatch?.()
    this.unwatch = this.client.subscribe(() => {
      if (!this.active) return
      if (this.client.stamp() !== this.stamp || this.client.epoch() !== this.epoch) this.boundary()
      // Task visibility and recovery-email notifications do not change this account's authentication.
      // Keep private drafts and an in-flight effect; submit rechecks self and the server checks every factor.
    })
    return this.load()
  }
  close() {
    this.active = false; this.unwatch?.(); this.unwatch = undefined
    this.put({ generation: this.state.generation + 1, phase: 'loading', busy: false, status: undefined, login: undefined, issue: undefined })
  }
  async load() {
    if (!this.active || this.pending) return
    const generation = this.state.generation + 1
    const stamp = this.stamp = this.client.stamp(), epoch = this.epoch = this.client.epoch()
    this.put({ generation, phase: 'loading', busy: true, status: undefined, login: undefined, issue: undefined })
    try {
      const me = await this.client.me()
      if (!this.fresh(generation, stamp, epoch)) return
      if (me.id !== this.userId || me.disabled) { this.boundary(); return }
      const status = await this.client.status()
      if (!this.fresh(generation, stamp, epoch)) return
      this.put({ phase: status.passwordSet ? 'form' : 'forbidden', busy: false, status, login: me.login })
    } catch (error) {
      if (!this.fresh(generation, stamp, epoch)) return
      const problem = issueFor(error)
      const issue: OwnPasswordIssue = problem.kind === 'uncertain'
        ? { kind: 'unavailable', message: 'Не удалось загрузить состояние пароля. Повторите проверку позже или обратитесь к администратору.' }
        : problem
      this.put({ phase: issue.kind === 'auth' ? 'login' : issue.kind === 'forbidden' ? 'forbidden' : 'failed', busy: false, issue })
    }
  }
  async submit(values: OwnPasswordValues) {
    const blocked = this.state.issue?.kind === 'throttled' && (this.state.issue.retryAt === undefined || this.state.issue.retryAt > Date.now())
    if (!this.active || this.pending || this.state.phase !== 'form' || !this.state.status || !this.state.login || blocked) return
    const generation = this.state.generation, stamp = this.stamp, epoch = this.epoch
    if (!this.fresh(generation, stamp, epoch)) return
    const problem = !values.currentPassword ? 'Введите текущий пароль.' : ownPasswordProblem(values.newPassword, values.repeatPassword, this.state.login)
      || (this.state.status.totpEnabled ? values.factor ? factorProblem(values.factor) : 'Подтвердите действие вторым фактором.' : values.factor ? 'Второй фактор не включён.' : null)
    if (problem) { this.put({ issue: { kind: 'validation', message: problem } }); return }
    this.pending = true; this.put({ busy: true, issue: undefined })
    let completed = false
    const confirm = (result: unknown) => {
      if (completed) return
      // A committed operation outlives its screen. A different authentication authority stays untouched.
      if (this.client.stamp() !== stamp || this.client.epoch() !== epoch) { if (this.active) this.boundary(); return }
      confirmedOwnPasswordChanged(result)
      completed = true
      if (this.active) this.put({ generation: this.state.generation + 1, phase: 'done', busy: false, status: undefined, login: undefined, issue: undefined })
      if (this.client.stamp() !== stamp || this.client.epoch() !== epoch) { if (this.active) this.boundary(); return }
      // The HTTP adapter calls this while it still owns the auth pause/cookie exchange. Store the public
      // outcome before ending that epoch; neither subscriber callbacks nor a new sign-in may be revoked.
      try { this.onRequireSignIn('password-changed') } finally {
        if (this.client.stamp() === stamp && this.client.epoch() === epoch) this.client.end(epoch)
      }
    }
    try {
      // Verify identity immediately before the effect as well as relying on the HTTP/session authority fence.
      const me = await this.client.me()
      if (!this.fresh(generation, stamp, epoch)) return
      if (me.id !== this.userId || me.disabled) { this.boundary(); return }
      const result = await this.client.change({ currentPassword: values.currentPassword, newPassword: values.newPassword, ...values.factor }, confirm)
      confirm(result) // Also supports injected clients without the coordinated HTTP callback.
    } catch (error) {
      if (!this.fresh(generation, stamp, epoch)) return
      const issue = issueFor(error)
      const keep = ['password', 'code', 'validation', 'throttled', 'unavailable'].includes(issue.kind)
      this.put({ phase: keep ? 'form' : issue.kind === 'auth' ? 'login' : issue.kind === 'forbidden' ? 'forbidden' : 'failed', busy: false, issue,
        status: keep ? this.state.status : undefined, login: keep ? this.state.login : undefined,
        generation: keep ? generation : generation + 1 })
    } finally { this.pending = false }
  }
}
