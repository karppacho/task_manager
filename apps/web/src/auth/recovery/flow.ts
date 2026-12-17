import type { PasswordRecoveryInfo, RecoveryEmailStatus, UserDto } from '@task-manager/shared/model'
import { apiErrorBody, FormError } from '../../api/errors'
import { localPasswordProblem } from '../passwordRules'
import { InvalidRecoveryProof, validRecoveryProof, type Factor, type RecoveryClient } from './api'

export interface RecoveryIssue { kind: 'auth' | 'code' | 'invalid' | 'throttled' | 'unavailable' | 'conflict' | 'validation'; message: string; retryAt?: number }
export function recoveryIssue(error: unknown): RecoveryIssue {
  if (error instanceof InvalidRecoveryProof) return { kind: 'invalid', message: 'Ссылка могла истечь, быть использована или отозвана. Также могло быть исчерпано допустимое число ошибочных подтверждений.' }
  if (error instanceof FormError) return { kind: 'validation', message: 'Проверьте заполнение полей и способ подтверждения.' }
  const body = apiErrorBody(error)
  switch (body?.error) {
    case 'unauthorized': case 'forbidden': case 'actor_changed': return { kind: 'auth', message: 'Нужен действующий вход с настроенной двухфакторной проверкой. Личные сведения скрыты.' }
    case 'invite_invalid': case 'not_found': return { kind: 'invalid', message: 'Ссылка могла истечь, быть использована или отозвана. Также могло быть исчерпано допустимое число ошибочных подтверждений.' }
    case 'invalid_code': return { kind: 'code', message: 'Неверный код. Проверьте его и попробуйте ещё раз.' }
    case 'throttled': return { kind: 'throttled', message: 'Слишком много попыток. Повторите позже.', retryAt: typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs) && body.retryAfterMs > 0 ? Date.now() + body.retryAfterMs : undefined }
    case 'conflict': return { kind: 'conflict', message: 'Адрес уже используется для восстановления доступа или его состояние изменилось. Проверьте собственный профиль.' }
    case 'weak_password': case 'validation': return { kind: 'validation', message: 'Проверьте заполнение полей. Пароль: от 10 до 256 символов, не совпадает с логином.' }
    default: return { kind: 'unavailable', message: 'Результат не удалось подтвердить. Сервис временно недоступен. Повторите проверку позже или обратитесь к администратору.' }
  }
}
const authIssue = (): RecoveryIssue => ({ kind: 'auth', message: 'Сессия изменилась или завершилась. Личные сведения скрыты; войдите снова.' })
export function recoveryPasswordProblem(password: string, repeat: string, login: string): string | null {
  return password.length > 256 ? 'Пароль должен быть не длиннее 256 символов.' : localPasswordProblem(password, repeat, login)
}
export function factorProblem(factor: Factor): string | null {
  if (Boolean(factor.code) === Boolean(factor.recoveryCode)) return 'Выберите один способ подтверждения.'
  if (factor.code !== undefined) return /^\d{6}$/.test(factor.code.trim()) ? null : 'Код из приложения — 6 цифр.'
  return factor.recoveryCode?.trim() && factor.recoveryCode.trim().length <= 64 ? null : 'Введите один резервный код.'
}
export function retryBlocked(issue?: RecoveryIssue): boolean {
  return issue?.kind === 'throttled' && (issue.retryAt === undefined || issue.retryAt > Date.now())
}
class Store<S extends { generation: number }> {
  protected generation = 0
  protected active = false
  protected pending = false
  protected stamp: string
  protected unwatch?: () => void
  private readonly listeners = new Set<() => void>()
  constructor(protected readonly client: RecoveryClient, protected state: S) { this.stamp = client.stamp() }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  protected put(change: Partial<S>) { this.state = { ...this.state, ...change, generation: this.generation }; this.listeners.forEach(listener => listener()) }
  protected current(generation: number) { return this.active && generation === this.generation }
  close() { this.active = false; this.generation++; this.unwatch?.(); this.unwatch = undefined }
}
export interface RequestState { generation: number; phase: 'form' | 'accepted'; busy: boolean; issue?: RecoveryIssue }
export class PasswordRequestFlow extends Store<RequestState> {
  constructor(client: RecoveryClient) { super(client, { generation: 0, phase: 'form', busy: false }) }
  open() {
    this.active = true
    this.unwatch = this.client.subscribe(() => {
      if (this.stamp !== this.client.stamp()) { this.stamp = this.client.stamp(); this.generation++; this.put({ phase: 'form', busy: false, issue: undefined }) }
    })
  }
  again() { if (!this.pending) { this.generation++; this.put({ phase: 'form', busy: false, issue: undefined }) } }
  async submit(email: string) {
    if (!this.active || this.pending || retryBlocked(this.state.issue)) return
    const generation = this.generation
    this.pending = true; this.put({ busy: true, issue: undefined })
    try { await this.client.requestPassword(email); if (this.current(generation)) this.put({ phase: 'accepted', busy: false }) }
    catch (error) { if (this.current(generation)) this.put({ busy: false, issue: recoveryIssue(error) }) }
    finally { this.pending = false }
  }
}
export interface PasswordState { generation: number; phase: 'loading' | 'form' | 'failed' | 'invalid' | 'done'; busy: boolean; info?: PasswordRecoveryInfo; me?: UserDto; issue?: RecoveryIssue }
export class PasswordRecoveryFlow extends Store<PasswordState> {
  constructor(client: RecoveryClient, private readonly token: string) { super(client, { generation: 0, phase: 'loading', busy: false }) }
  open() {
    this.active = true
    this.unwatch = this.client.subscribe(() => {
      // SESSION_START deliberately changes the epoch for our successful confirmation. HTTP owns that arbitration.
      if (this.client.stamp() === this.stamp) return
      if (this.pending) this.put({ phase: 'loading', info: undefined, me: undefined })
      else void this.load()
    })
    return this.load()
  }
  async load() {
    if (!this.active || this.pending) return
    const generation = ++this.generation; this.stamp = this.client.stamp()
    this.put({ phase: 'loading', busy: true, info: undefined, me: undefined, issue: undefined })
    try {
      validRecoveryProof(this.token)
      const info = await this.client.inspectPassword(this.token)
      if (!this.current(generation)) return
      if (this.stamp !== this.client.stamp()) this.put({ phase: 'failed', busy: false, issue: authIssue() })
      else this.put({ phase: 'form', busy: false, info })
    } catch (error) {
      if (this.current(generation)) { const issue = recoveryIssue(error); this.put({ phase: issue.kind === 'invalid' ? 'invalid' : 'failed', busy: false, issue }) }
    }
  }
  async confirm(password: string, repeat: string, factor: Factor) {
    if (!this.active || this.pending || this.state.phase !== 'form' || !this.state.info || retryBlocked(this.state.issue)) return
    if (this.client.stamp() !== this.stamp) { void this.load(); return }
    const problem = recoveryPasswordProblem(password, repeat, this.state.info.login) || factorProblem(factor)
    if (problem) { this.put({ issue: { kind: 'validation', message: problem } }); return }
    const generation = this.generation
    this.pending = true; this.put({ busy: true, issue: undefined })
    try {
      const result = await this.client.confirmPassword({ token: this.token, password, ...factor })
      if (this.current(generation)) { this.stamp = this.client.stamp(); this.put({ phase: 'done', busy: false, info: undefined, me: result.me }) }
    } catch (error) {
      if (!this.current(generation)) return
      const issue = recoveryIssue(error)
      const keepForm = ['code', 'validation', 'throttled'].includes(issue.kind) && this.stamp === this.client.stamp()
      this.put({ phase: issue.kind === 'invalid' ? 'invalid' : keepForm ? 'form' : 'failed', busy: false, issue, info: keepForm ? this.state.info : undefined, me: undefined })
    } finally { this.pending = false }
  }
  completedMe() { return this.active && this.state.phase === 'done' && this.client.stamp() === this.stamp ? this.state.me : undefined }
}
export interface EmailState {
  generation: number; phase: 'loading' | 'status' | 'edit' | 'remove' | 'confirm' | 'done' | 'failed' | 'invalid' | 'login'
  busy: boolean; status?: RecoveryEmailStatus; me?: UserDto; issue?: RecoveryIssue
  outcome?: 'sent' | 'removed' | 'confirmed'
  draftEmail?: string
}
export class RecoveryEmailFlow extends Store<EmailState> {
  constructor(client: RecoveryClient, private readonly userId: string | undefined, private readonly token?: string) {
    super(client, { generation: 0, phase: userId ? 'loading' : 'login', busy: false })
  }
  open() {
    this.active = true
    this.unwatch = this.client.subscribe(source => { if (source !== this) void this.load() })
    return this.load()
  }
  private async fresh() {
    const stamp = this.client.stamp()
    const me = await this.client.me()
    if (!this.userId || me.id !== this.userId || me.disabled || stamp !== this.client.stamp()) throw authIssue()
    const status = await this.client.emailStatus()
    if (stamp !== this.client.stamp()) throw authIssue()
    return { me, status }
  }
  private issue(error: unknown): RecoveryIssue {
    return typeof error === 'object' && error !== null && 'kind' in error && error.kind === 'auth' ? authIssue() : recoveryIssue(error)
  }
  async load(mode?: 'status' | 'edit' | 'remove' | 'confirm' | 'done', outcome?: EmailState['outcome'], resend = false) {
    if (!this.active) return
    const generation = ++this.generation; this.stamp = this.client.stamp()
    if (!this.userId) { this.put({ phase: 'login', busy: false, status: undefined, me: undefined, outcome: undefined, issue: undefined }); return }
    this.put({ phase: 'loading', busy: true, status: undefined, me: undefined, issue: undefined, outcome })
    try {
      if (this.token !== undefined) validRecoveryProof(this.token)
      const data = await this.fresh()
      if (!this.current(generation) || this.client.stamp() !== this.stamp) return
      const phase = mode ?? (this.token ? 'confirm' : 'status')
      if (phase === 'confirm' && !data.status.pendingEmail) {
        this.put({ phase: 'invalid', busy: false, issue: { kind: 'invalid', message: 'Ссылка могла истечь, быть использована или отозвана.' }, status: undefined, me: undefined })
        return
      }
      this.put({ ...data, phase, busy: false, draftEmail: resend ? data.status.pendingEmail ?? '' : '' })
    } catch (error) {
      if (!this.current(generation)) return
      const issue = this.issue(error)
      this.put({ phase: issue.kind === 'auth' ? 'login' : issue.kind === 'invalid' ? 'invalid' : 'failed', busy: false, status: undefined, me: undefined, issue, outcome: issue.kind === 'auth' ? undefined : outcome })
    }
  }
  async mutate(action: 'request' | 'remove' | 'confirm', input?: { email?: string; factor: Factor }) {
    const expected = action === 'request' ? 'edit' : action === 'remove' ? 'remove' : 'confirm'
    if (!this.active || this.pending || this.state.phase !== expected || retryBlocked(this.state.issue)) return
    if (this.client.stamp() !== this.stamp) { void this.load(); return }
    const problem = action === 'confirm' ? null : input ? factorProblem(input.factor) : 'Введите второй фактор.'
    if (problem) { this.put({ issue: { kind: 'validation', message: problem } }); return }
    const generation = this.generation
    this.pending = true; this.put({ busy: true, issue: undefined })
    try {
      const fresh = await this.fresh()
      if (!this.current(generation) || this.client.stamp() !== this.stamp) return
      if (action === 'request' && !fresh.status.configured) { this.put({ busy: false, issue: { kind: 'unavailable', message: 'Отправка почты сейчас недоступна. Попробуйте позже или обратитесь к администратору.' } }); return }
      if (action === 'request') await this.client.requestEmail({ email: input?.email ?? '', ...input!.factor })
      else if (action === 'remove') await this.client.removeEmail(input!.factor)
      else await this.client.confirmEmail(this.token ?? '')
      this.client.changed(this) // Refresh another mounted slot even if this instance/token was closed while the effect ran.
      if (this.active) await this.load(action === 'confirm' ? 'done' : 'status', action === 'request' ? 'sent' : action === 'remove' ? 'removed' : 'confirmed')
    } catch (error) {
      if (!this.current(generation)) return
      const issue = this.issue(error)
      const keep = ['code', 'validation', 'throttled'].includes(issue.kind) && this.stamp === this.client.stamp()
      this.put({ phase: issue.kind === 'auth' ? 'login' : issue.kind === 'invalid' ? 'invalid' : keep ? expected : 'failed', busy: false, issue, status: keep ? this.state.status : undefined, me: keep ? this.state.me : undefined, outcome: undefined })
    } finally { this.pending = false }
  }
}
