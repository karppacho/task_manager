import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { OwnershipPreviewDto, UserDto } from '@task-manager/shared/model'
import { Sheet } from '../components/ui'
import { fullName } from '../workspace'
import { ownershipApi } from './ownershipApi'
import { mayOfferOwnership, OwnershipFlow, type OwnershipClient } from './ownershipFlow'
import { ownershipTree, type OwnershipTreeNode } from './ownershipTree'
import './ownership.css'

export interface OwnershipSheetProps {
  user: UserDto
  viewer: UserDto
  onChanged: () => Promise<void>
  onClose: () => void
  /** The isolated browser harness supplies fixtures through the same interface. */
  client?: OwnershipClient
  /** A profile owns this flow above its replaceable private card body. */
  flow?: OwnershipFlow
}

function Icon({ kind }: { kind: 'check' | 'lock' | 'alert' }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      {kind === 'check' ? <path d="m5 12 4 4L19 6" /> : kind === 'lock' ? (
        <>
          <rect x="5" y="10" width="14" height="11" rx="3" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
        </>
      ) : (
        <>
          <path d="m12 3 10 18H2L12 3Z" />
          <path d="M12 9v4m0 4h.01" />
        </>
      )}
    </svg>
  )
}

function Tree({ nodes }: { nodes: OwnershipTreeNode[] }) {
  const ids = new Set(nodes.map(node => node.id))
  const roots = nodes.filter(node => node.managerId === null || !ids.has(node.managerId))
  function row(node: OwnershipTreeNode, path: Set<string>) {
    if (path.has(node.id)) return <li key={node.id} className="muted">Связь требует новой проверки</li>
    const seen = new Set([...path, node.id])
    const children = nodes.filter(child => child.managerId === node.id)
    return (
      <li
        key={node.id}
        className={`tree-node${node.changed ? ' is-changed' : ''}${node.owner ? ' is-owner' : ''}`}
        data-person={node.id}
        data-manager={node.managerId ?? ''}
      >
        <div className="tree-person">
          <span className="tree-initials">{node.name.split(' ').filter(Boolean).slice(0, 2).map(part => part[0]).join('')}</span>
          <div>
            <p className="tree-name">{node.name}</p>
            <p className="tree-meta">
              {node.owner ? 'Собственник · без руководителя' : node.admin ? 'Администратор' : node.jobTitle || 'Сотрудник'}
              {node.disabled ? ' · отключён' : ''}
              {node.managerId !== null && !ids.has(node.managerId) ? ' · руководитель недоступен' : ''}
            </p>
          </div>
        </div>
        {children.length > 0 && <ul className="tree-children">{children.map(child => row(child, seen))}</ul>}
      </li>
    )
  }
  return <ul className="tree-list">{(roots.length ? roots : nodes).map(node => row(node, new Set()))}</ul>
}

function Preview({ preview, users, onSelect }: { preview: OwnershipPreviewDto; users: UserDto[]; onSelect: () => void }) {
  const names = new Map(preview.treeSnapshot?.map(user => [user.userId, user.name]))
  const name = (id: string) => names.get(id) ?? 'Сотрудник недоступен'
  return (
    <>
      {preview.conflicts.length > 0 && (
        <div className="ownership-notice error-note" role="alert">
          <strong>Передача нарушит структуру отделов</strong>
          {preview.conflicts.map(conflict => (
            <div key={conflict.unitId}>
              <p>Отдел «{conflict.unitName}». Руководитель — {name(conflict.headUserId)}.</p>
              <p>{conflict.reason === 'inactive_head'
                ? 'Руководитель отдела неактивен.'
                : <>Вне подчинения руководителя окажутся: {conflict.userIds.map(name).join(', ')}.</>}</p>
            </div>
          ))}
          <p>Сначала согласуйте состав отдела или его руководителя, затем повторите проверку.</p>
        </div>
      )}
      <section>
        <div className="recipient-heading">
          <h3 className="section-title">Роль собственника</h3>
          <button type="button" className="text-button" onClick={onSelect} data-action="edit-recipient">Изменить получателя</button>
        </div>
        <Pair preview={preview} />
      </section>
      <section>
        <h3 className="section-title">Что произойдёт</h3>
        <ul className="impact-list">
          <li><strong>{preview.newOwner.name}</strong> станет собственником. Руководителя у нового собственника не будет.</li>
          <li><strong>{preview.oldOwner.name}</strong> станет администратором в подчинении у нового собственника.</li>
          <li>Остальные связи с руководителями, отделы и офисы сохранятся.</li>
        </ul>
      </section>
      <section>
        <h3 className="section-title">Как изменится дерево</h3>
        <div className="trees">
          <div className="tree-card" data-tree="before">
            <h3>Сейчас</h3>
            <Tree nodes={ownershipTree(preview, users, false)} />
          </div>
          <div className="tree-card" data-tree="after">
            <h3>После передачи</h3>
            <Tree nodes={ownershipTree(preview, users, true)} />
          </div>
        </div>
        <p className="tree-legend"><span />Изменится роль или непосредственный руководитель</p>
        <p className="links-note">Остальные связи с руководителями сохранятся. Уровни в дереве могут измениться.</p>
      </section>
    </>
  )
}
function Pair({ preview }: { preview: OwnershipPreviewDto }) {
  return (
    <div className="transfer-pair">
      <div className="pair-person">
        <span className="pair-label">Сейчас</span>
        <strong>{preview.oldOwner.name}</strong>
        <span className="pair-status">Вы · собственник</span>
      </div>
      <span className="pair-arrow" aria-hidden="true">→</span>
      <div className="pair-person">
        <span className="pair-label">После передачи</span>
        <strong>{preview.newOwner.name}</strong>
        <span className="pair-status">Новый собственник</span>
      </div>
    </div>
  )
}

export function OwnershipSheet({ user, viewer, onChanged, onClose, client = ownershipApi, flow: providedFlow }: OwnershipSheetProps) {
  const changed = useRef(onChanged)
  changed.current = onChanged
  const flow = useMemo(() => providedFlow ?? new OwnershipFlow(client, user.id, () => changed.current()), [providedFlow, client, user.id])
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot)
  const [factor, setFactor] = useState<'totp' | 'recovery'>('totp')
  const [code, setCode] = useState('')
  const [agreed, setAgreed] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState(user.id)
  const scroll = useRef<HTMLDivElement>(null)
  const codeInput = useRef<HTMLInputElement>(null)
  useEffect(() => { void flow.open(); return () => flow.close() }, [flow])
  useEffect(() => flow.observeViewer(viewer), [flow, viewer.id, viewer.role, viewer.disabled])
  useEffect(() => { setCode(''); setAgreed(false); scroll.current?.scrollTo({ top: 0 }) }, [state.phase, state.targetId])
  const mutationPending = state.busy && (state.phase === 'confirm' || state.committed)
  function close() { flow.close(); onClose() }
  const preview = state.preview
  const users = state.context?.users ?? []
  const candidates = users.filter(person => state.context && mayOfferOwnership(state.context.viewer, person))
  const candidatesFound = candidates.filter(person => `${fullName(person)} ${person.jobTitle}`.toLocaleLowerCase('ru').includes(search.trim().toLocaleLowerCase('ru')))
  const ready = agreed && !state.busy && (factor === 'totp' ? /^\d{6}$/.test(code) : Boolean(code.trim()) && code.trim().length <= 64)
  async function confirm() {
    if (!ready) return
    const proof = factor === 'totp' ? { code } : { recoveryCode: code.trim() }
    setCode('')
    await flow.confirm(proof)
    if (flow.getSnapshot().issue?.kind === 'code') codeInput.current?.focus()
  }
  function pickFactor(next: 'totp' | 'recovery') { setFactor(next); setCode('') }
  const title = state.phase === 'success' ? 'Готово'
    : state.phase === 'select' ? 'Кому передать роль?'
      : state.phase === 'confirm' ? 'Подтвердите передачу'
        : state.phase === 'blocked' ? 'Подтверждение недоступно'
          : preview && !preview.canConfirm ? 'Передача пока недоступна' : 'Передать роль собственника?'
  const caption = state.phase === 'confirm' ? 'Подтверждение 2FA'
    : state.phase === 'success' ? 'Передача завершена' : 'Проверка изменений'
  return <Sheet title={title} caption={<p className="ownership-eyebrow">{caption}</p>} onClose={close}>
    <div className="ownership-sheet" data-state={state.phase} aria-busy={state.busy}>
      <div className="ownership-scroll" ref={scroll}>
        {state.issue && <div className="ownership-notice error-note" role="alert">
          <Icon kind="alert" />
          <p>{state.issue.message}</p>
        </div>}
        {state.phase === 'loading' && <p className="muted" role="status">Проверяем полномочия и изменения структуры…</p>}
        {state.phase === 'select' && <section>
          <p className="section-lead">Выберите активного сотрудника. Перед подтверждением вы увидите изменения роли и дерева компании.</p>
          <label className="field search-field">
            <span className="field-label">Найти сотрудника</span>
            <input
              id="ownership-search"
              className="input"
              type="search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="Имя или должность"
            />
          </label>
          <div className="recipient-list" role="radiogroup" aria-label="Новый собственник">
            {candidatesFound.map(person => (
              <label key={person.id} className={`recipient-option${selected === person.id ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="ownership-recipient"
                  value={person.id}
                  checked={selected === person.id}
                  onChange={() => setSelected(person.id)}
                />
                <span>
                  <strong>{fullName(person)}</strong>
                  <p>{person.jobTitle}</p>
                  <p>Руководитель: {users.find(manager => manager.id === person.managerId)
                    ? fullName(users.find(manager => manager.id === person.managerId)!) : 'Не указан'}</p>
                </span>
                <span className="active-state">Активен</span>
              </label>
            ))}
          </div>
          {!candidatesFound.length && <p className="muted">Сотрудник не найден. Попробуйте другое имя.</p>}
          <p className="links-note">В списке только активные сотрудники. Вы не можете передать роль себе.</p>
        </section>}
        {state.phase === 'review' && preview && (
          <Preview preview={preview} users={users} onSelect={() => { setSelected(state.targetId); flow.select() }} />
        )}
        {state.phase === 'confirm' && preview && <section>
          <p className="security-description">Новый собственник — <strong>{preview.newOwner.name}</strong>. Вы станете администратором в подчинении у нового собственника.</p>
          <Pair preview={preview} />
          <div className="security-form">
            <p>Подтвердите действие своим текущим вторым фактором.</p>
            <div className="factor-switch" aria-label="Способ подтверждения">
              <button
                type="button"
                disabled={state.busy}
                className={factor === 'totp' ? 'is-active' : ''}
                aria-pressed={factor === 'totp'}
                onClick={() => pickFactor('totp')}
              >Код из приложения</button>
              <button
                type="button"
                disabled={state.busy}
                className={factor === 'recovery' ? 'is-active' : ''}
                aria-pressed={factor === 'recovery'}
                onClick={() => pickFactor('recovery')}
              >Резервный код</button>
            </div>
            <label className="field">
              <span className="field-label">{factor === 'totp' ? 'Код из приложения' : 'Резервный код'}</span>
              <input
                ref={codeInput}
                id="ownership-code"
                className={`input code-input${factor === 'recovery' ? ' recovery-input' : ''}`}
                type="text"
                inputMode={factor === 'totp' ? 'numeric' : 'text'}
                maxLength={factor === 'totp' ? 6 : 64}
                autoComplete="one-time-code"
                value={code}
                onChange={event => setCode(event.target.value)}
                disabled={state.busy}
                aria-invalid={state.issue?.kind === 'code'}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void confirm() } }}
                placeholder={factor === 'totp' ? '000000' : 'XXXX-XXXX'}
              />
              <span className="field-hint">{factor === 'totp' ? 'Шесть цифр из приложения-аутентификатора.' : 'Один из сохранённых резервных кодов входа.'}</span>
            </label>
            <label className="check-row">
              <input
                id="ownership-acknowledge"
                type="checkbox"
                checked={agreed}
                disabled={state.busy}
                onChange={event => setAgreed(event.target.checked)}
              />
              <span>Понимаю: новый собственник — {preview.newOwner.name}. Я останусь администратором в подчинении у него.</span>
            </label>
            <p className="security-note"><Icon kind="lock" />Доступность передачи проверяется ещё раз при подтверждении.</p>
          </div>
        </section>}
        {state.phase === 'success' && preview && <section>
          <div className="success-hero">
            <span className="success-mark">
              <Icon kind="check" />
            </span>
            <h3>Роль собственника передана</h3>
            <p>Теперь собственник — {preview.newOwner.name}. Изменения роли и структуры выполнены вместе.</p>
          </div>
          <dl className="success-facts">
            <div>
              <dt>Новый собственник</dt>
              <dd>{preview.newOwner.name}<br />
                <span className="muted">Без руководителя</span>
              </dd>
            </div>
            <div>
              <dt>Вы</dt>
              <dd>{preview.oldOwner.name}<br />
                <span className="muted">Администратор · Руководитель: {preview.newOwner.name}</span>
              </dd>
            </div>
          </dl>
          <div className="tree-card">
            <h3>Дерево после передачи</h3>
            <Tree nodes={ownershipTree(preview, users, true)} />
          </div>
          <p className="links-note">Остальные связи с руководителями, отделы и офисы сохранены.</p>
        </section>}
      </div>
      <div className="ownership-footer">
        {state.phase === 'confirm' && (
          <button type="button" className="text-button footer-back" disabled={state.busy} onClick={() => flow.back()}>Назад</button>
        )}
        <div className="footer-actions">
          <button type="button" className="btn btn-secondary" disabled={mutationPending} onClick={close}>
            {state.phase === 'success' || state.phase === 'blocked' ? 'Закрыть' : 'Отмена'}
          </button>
          {state.phase === 'select' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!candidates.some(person => person.id === selected)}
              onClick={() => void flow.load(selected)}
            >Посмотреть изменения</button>
          )}
          {state.phase === 'review' && (
            <button
              type="button"
              id="ownership-continue"
              className="btn btn-primary"
              disabled={!preview?.canConfirm || state.busy}
              onClick={() => flow.continue()}
            >Продолжить</button>
          )}
          {state.phase === 'confirm' && (
            <button
              type="button"
              id="ownership-confirm"
              className="btn btn-primary btn-danger"
              disabled={!ready}
              onClick={() => void confirm()}
            >{state.busy ? 'Передаём…' : 'Передать роль'}</button>
          )}
          {state.phase === 'blocked' && state.issue?.kind !== 'forbidden' && state.issue?.kind !== 'no2fa' && (
            <>
              <button type="button" className="text-button" disabled={!state.context} onClick={() => flow.select()}>Другой сотрудник</button>
              <button type="button" className="btn btn-primary" onClick={() => void flow.load()}>Обновить проверку</button>
            </>
          )}
          {state.phase === 'success' && state.issue?.kind === 'refresh' && (
            <button type="button" className="btn btn-primary" disabled={state.busy} onClick={() => void flow.refreshCommitted()}>
              Обновить данные
            </button>
          )}
        </div>
      </div>
    </div>
  </Sheet>
}
