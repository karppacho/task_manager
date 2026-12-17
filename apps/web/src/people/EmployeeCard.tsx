import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type Ref } from 'react'
import {
  JobTitle,
  UpdateMyContactsInput,
  WORK_FORMATS,
  WORK_FORMAT_LABELS,
  WorkSchedule,
  canEditPlacement,
  canEditProfile,
  canSeePulse,
  hasRight,
  managerCandidates,
  personName,
  type EmployeeCardDto,
  type MeResponse,
  type UserDto,
  type WorkFormat,
} from '@task-manager/shared/model'
import { DEMO, serverApi } from '../api'
import { plural } from '../dates'
import { FormError } from '../api/errors'
import { avatarApi, peopleApi } from '../api/server'
import { request } from '../api/http'
import { AUTH_CHECK_PATH } from '../pwa/cookieExchange'
import { WriteButton } from './WriteButton'
import { Avatar } from '../components/TaskParts'
import { Fold } from '../components/Fold'
import { ErrorNote, Sheet, formatMoment, useAction } from '../components/ui'
import { findUser, fullName, type Lookup } from '../workspace'
import { AdminActions } from '../admin/card/AdminActions'
import { OwnershipSheet } from '../admin/OwnershipSheet'
import { OwnershipFlow } from '../admin/ownershipFlow'
import { ownershipApi } from '../admin/ownershipApi'
import { ownershipProfileVisible } from '../admin/ownershipProfileLifetime'
import { NameRow } from '../admin/card/NameRow'
import { PlacementFacts } from '../admin/card/PlacementFacts'
import { officeAfterManagerChange } from '../admin/placement'
import { RightsBlock } from '../admin/card/RightsBlock'
import { useFeatures } from '../features'
import { PulseBlock } from '../pulse/PulseBlock'
import { TelegramLink } from '../telegram/TelegramLink'
import { Editable, Fact, FactRows } from './CardParts'
import { InviteLinkCard, type IssuedInvite } from './InviteLinkCard'
import { finishReset, recheckReset, resetAccessDenied, type ProfileReset } from './profileLink'
import { squareAvatar } from './photo'
import { DAY_LABELS, formatSchedule } from './schedule'
import './people.css'
import { EmployeeHeadAssignments, EmployeeStructure } from '../structure/EmployeeStructure'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'
import { Icon, type IconName } from '../offices/icons'
import './employeeProfile.css'

export interface EmployeeCardProps {
  userId: string
  lookup: Lookup
  /** Opens another person's card (the manager, a report). */
  onOpen: (userId: string) => void
  /** Refetch the workspace after a change (job title, manager, …). */
  onChanged: () => Promise<void>
  onClose: () => void
}

/** Called after a save; with the saved person when the server returned one. The blocks of admin/card get it too. */
export type Changed = (updated?: UserDto) => Promise<void>

const formatDay = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' })

/** Digits and a leading + only, for a tel: link. */
const telHref = (phone: string) => `tel:${phone.replace(/[^\d+]/g, '')}`

/**
 * The employee card: job title and its history, manager and reports as links, contacts, last
 * sign-in, and the actions the viewer may take.
 */
export function EmployeeCard({ userId, lookup, onOpen, onChanged, onClose }: EmployeeCardProps) {
  return (
    <Sheet title={fullName(findUser(lookup, userId))} onClose={onClose}>
      <EmployeeProfile userId={userId} lookup={lookup} onOpen={onOpen} onChanged={onChanged} onClose={onClose} />
    </Sheet>
  )
}

export interface EmployeeProfileProps extends EmployeeCardProps {
  /** C supplies the recovery-email component. It only mounts in the active viewer's own profile. */
  selfEmailSlot?: ReactNode
  layout?: 'drawer' | 'page'
  identityHeading?: 'h1' | 'h2'
  identityBadge?: ReactNode
  identityActions?: ReactNode
  /** Supplied by the page so a viewer switch masks previous private profile data during render. */
  viewerId?: string
  /** Current workspace/access identity, even when the viewer ID itself stays the same. */
  accessSource?: object
}

interface ProfileOwnership {
  identity: object
  access: object
  user: UserDto
  viewer: UserDto
  flow: OwnershipFlow
}
const noOwnershipSnapshot = () => null
const noOwnershipSubscription = () => () => {}

export function EmployeeProfile(props: EmployeeProfileProps) {
  return DEMO ? <DemoProfile {...props} /> : <LiveProfile {...props} />
}

function DemoProfile({ userId, viewerId, lookup, onOpen, identityHeading, identityBadge }: EmployeeProfileProps) {
  const user = findUser(lookup, userId)
  const viewer = viewerId && lookup.users.get(viewerId)
  const manager = user.managerId && lookup.users.get(user.managerId)
  const reports = [...lookup.users.values()].filter(person => person.managerId === user.id)
  const office = user.officeId && lookup.offices.get(user.officeId)
  const divisions = [...lookup.divisions.values()].filter(item => user.divisionScope === 'all' || user.divisionIds.includes(item.id))
  const link = (person: UserDto) => <button type="button" className="link-button" onClick={() => onOpen(person.id)}>{fullName(person)}</button>
  return <>
    <EmployeeProfileIdentity user={user} lookup={lookup} heading={identityHeading} badge={identityBadge} location={office ? office.name : undefined} />
    <div className="employee-profile-body">
      <div className="employee-profile-grid">
        <ProfileSection title="Работа на фестивале" icon="briefcase">
          <dl className="profile-facts">
            <div className="card-fact"><dt>Роль</dt><dd>{user.jobTitle}</dd></div>
            {manager && <div className="card-fact"><dt>Руководитель</dt><dd>{link(manager)}</dd></div>}
            {office && <div className="card-fact"><dt>Площадка</dt><dd>{office.name} · {office.address}</dd></div>}
            <div className="card-fact"><dt>Направления</dt><dd>{divisions.map(item => item.name).join(', ')}</dd></div>
          </dl>
        </ProfileSection>
        <ProfileSection title={reports.length ? 'Подчинённые' : 'Коллеги по отделу'} icon="people">
          <ul className="card-list">
            {(reports.length ? reports : [...lookup.users.values()].filter(person => person.id !== user.id && person.unitId === user.unitId))
              .map(person => <li key={person.id}>{link(person)} · {person.jobTitle}</li>)}
          </ul>
        </ProfileSection>
      </div>
      {viewer && canSeePulse(lookup.org, viewer, user.id) && <PulseBlock userId={user.id} viewer={viewer} lookup={lookup} />}
    </div>
  </>
}

function LiveProfile({ userId, lookup, onOpen, onChanged, onClose, selfEmailSlot, layout = 'drawer', identityHeading, identityBadge, identityActions, viewerId, accessSource }: EmployeeProfileProps) {
  const listed = findUser(lookup, userId)
  const generation = useContentGeneration(), session = sessionRevision()
  const [reloads, setReloads] = useState(0)
  // buildLookup recreates its maps on clock ticks. Only changed directory values invalidate open forms.
  const directory = useMemo(() => JSON.stringify([...lookup.users].sort(([left], [right]) => left.localeCompare(right))), [lookup.users])
  const key = useMemo(() => ({ userId, viewerId, accessSource, directory, generation, session, reloads }), [userId, viewerId, accessSource, directory, generation, session, reloads])
  // Ordinary card refreshes replace private content; the transfer itself has a separate, stricter security lifetime.
  const identity = useMemo(() => ({ userId, viewerId, generation, session }), [userId, viewerId, generation, session])
  const [ownership, setOwnership] = useState<ProfileOwnership | null>(null)
  const ownershipState = useSyncExternalStore(ownership?.flow.subscribe ?? noOwnershipSubscription, ownership?.flow.getSnapshot ?? noOwnershipSnapshot)
  const ownershipChanged = useRef<() => Promise<void>>(async () => {})
  const [stored, setStored] = useState<{ key: object; card: EmployeeCardDto | null; viewer: UserDto | null; error: unknown } | null>(null)
  const [issued, setIssued] = useState<{ key: object; invite: IssuedInvite } | null>(null)
  const [reset, setReset] = useState<ProfileReset | null>(null)
  const previousResetRead = useRef(Promise.resolve())
  const resetField = useRef<HTMLInputElement>(null)
  const focusedReset = useRef<ProfileReset['operation'] | null>(null)
  useEffect(() => {
    let alive = true
    const current = () => alive && generation === contentGeneration() && session === sessionRevision()
    const clear = () => { alive = false; setStored(null); setIssued(null); setReset(null); setOwnership(null) }
    const offContent = onContentChange(clear), offSession = onSessionEnded(clear)
    setStored(null)
    setIssued(null)
    const checked = reset?.operation.identity === identity ? reset : null
    if (!checked) setReset(value => value?.operation.identity === identity ? value : null)
    // One URL per issued reset. A profile read already running before the POST cannot answer this check.
    // Repeated reads of this same link retain the ordinary per-resource throttling and coalescing.
    const expiresAt = checked?.invite?.link.expiresAt
    const cardRead = expiresAt ? previousResetRead.current.then(() => {
      if (!current()) throw new DOMException('Aborted', 'AbortError')
      return request<EmployeeCardDto>('GET', `/users/${encodeURIComponent(userId)}?resetAt=${encodeURIComponent(expiresAt)}`)
    }) : peopleApi.card(userId)
    if (expiresAt) previousResetRead.current = cardRead.then(() => {}, () => {})
    const viewerRead = checked ? request<MeResponse>('GET', AUTH_CHECK_PATH.slice('/api'.length)) : serverApi.me()
    // Both reads enforce current server rights. Never combine a fresh card with a previous viewer's grants.
    void Promise.all([cardRead, viewerRead]).then(
      ([card, { me }]) => {
        if (!current()) return
        setReset(value => recheckReset(value, checked, key, me, card))
        setStored({ key, card, viewer: me, error: null })
      },
      (error: unknown) => {
        if (!current()) return
        if (resetAccessDenied(error)) setReset(value => value?.operation === checked?.operation ? null : value)
        setStored({ key, card: null, viewer: null, error })
      },
    )
    return () => { alive = false; offContent(); offSession() }
  }, [key, identity, userId, generation, session])

  // Mask old card, errors and invite links during render, before effects run for another user/access snapshot.
  const own = stored?.key === key ? stored : null
  const card = own?.card ?? null, viewer = own?.viewer ?? null
  const loadError = own?.error ?? null
  const resetVisible = reset?.refreshFinished && reset.access === key && reset.operation.identity === identity && reset.invite && Date.parse(reset.invite.link.expiresAt) > Date.now()
  const invite = issued?.key === key ? issued.invite : resetVisible ? reset.invite : null
  useEffect(() => {
    if (!reset?.refreshFinished || !invite || invite !== reset.invite || !resetField.current || focusedReset.current === reset.operation) return
    focusedReset.current = reset.operation
    if (document.visibilityState === 'hidden') return
    resetField.current.focus({ preventScroll: true })
    resetField.current.scrollIntoView({ block: 'center' })
  }, [invite, reset, card])
  const directoryViewer = ownership ? lookup.users.get(ownership.viewer.id) : undefined
  const ownershipVisible = Boolean(ownership && directoryViewer && !directoryViewer.disabled && ownershipState && ownershipProfileVisible(ownership,
    { identity, access: key, viewer: viewer ?? directoryViewer, error: loadError }, ownershipState))
  useEffect(() => {
    if (ownership && !ownershipVisible) { ownership.flow.close(); setOwnership(null) }
  }, [ownership, ownershipVisible])
  useEffect(() => () => ownership?.flow.close(), [ownership])

  // `updated` is what the server returned for the saved person: show it now, the reload below takes a while.
  async function changed(updated?: UserDto) {
    if (updated) setStored(value => value?.key === key && value.card ? { ...value, card: { ...value.card, user: updated } } : value)
    await onChanged()
    setReloads((n) => n + 1)
  }
  ownershipChanged.current = () => changed()
  function openOwnership(user: UserDto, viewer: UserDto) {
    setOwnership({ identity, access: key, user, viewer,
      flow: new OwnershipFlow(ownershipApi, user.id, () => ownershipChanged.current()) })
  }

  async function resetSignIn() {
    if (!card || !viewer) return
    const { user } = card
    const operation = { identity, userId: user.id, viewerId: viewer.id }
    setIssued(null)
    setReset({ operation, access: null, invite: null })
    try {
      const link = await peopleApi.reinvite(user.id)
      setReset(value => finishReset(value, operation, { user, link }))
    } catch (error) {
      setReset(value => finishReset(value, operation, null))
      throw error
    }
    try {
      await onChanged()
    } finally {
      setReset(value => value?.operation === operation ? { ...value, refreshFinished: true } : value)
      setReloads(count => count + 1)
    }
  }

  const user = card?.user ?? listed
  const page = layout === 'page'
  const tags = (user.role === 'owner' || user.isAdmin || user.disabled) && (
    <span className="task-tags">
      {user.role === 'owner' && <span className="tag tag-hot">Собственник</span>}
      {user.isAdmin && <span className="tag">Администратор</span>}
      {user.disabled && <span className="tag tag-cancelled">Отключён</span>}
    </span>
  )
  const photo = viewer?.id === user.id && !user.disabled && <PhotoControls user={user} onChanged={changed} />
  return (
    <>
      {page ? (
        <EmployeeProfileIdentity user={user} lookup={lookup} heading={identityHeading} badge={identityBadge} tags={tags}
          actions={photo || identityActions ? <>{photo}{identityActions}</> : undefined} />
      ) : <div className="card-head">
        <Avatar user={user} large />
        <div className="card-head-side">
          {tags || <span className="task-tags" />}
          {photo}
        </div>
      </div>}
      {loadError != null && <ErrorNote error={loadError} />}
      {card && viewer && (
        <CardBody card={card} viewer={viewer} lookup={lookup} onOpen={onOpen} onChanged={changed} onReset={resetSignIn} onInvite={value => {
          setIssued(value ? { key, invite: value } : null)
          setReset(current => current?.operation === reset?.operation ? null : current)
        }} invite={invite} resetField={resetField} onClose={onClose} selfEmailSlot={selfEmailSlot} page={page} onOwnership={openOwnership} />
      )}
      {ownership && ownershipVisible && <OwnershipSheet user={ownership.user} viewer={viewer ?? directoryViewer ?? ownership.viewer}
        flow={ownership.flow} onChanged={() => changed()} onClose={() => setOwnership(null)} />}
      {!card && loadError == null && <p className="muted">Загружаем…</p>}
    </>
  )
}

export function EmployeeProfileIdentity({ user, lookup, heading: Heading = 'h1', badge, tags, actions, location }: {
  user: UserDto
  lookup: Lookup
  heading?: 'h1' | 'h2'
  badge?: ReactNode
  tags?: ReactNode
  actions?: ReactNode
  location?: string
}) {
  return (
    <header className="employee-identity">
      <div className="employee-identity-person">
        <Avatar user={user} large />
        <div className="employee-identity-text">
          <div className="employee-identity-name">
            <Heading>{fullName(user)}</Heading>
            {badge}
          </div>
          <p>{user.jobTitle || 'Роль не указана'} · {user.unitId ? lookup.units.get(user.unitId)?.name ?? 'Отдел не найден' : 'Без отдела'}</p>
          {location && <p>{location}</p>}
        </div>
      </div>
      {tags}
      {actions && <div className="employee-identity-actions">{actions}</div>}
    </header>
  )
}

/** «Сменить фото» / «Убрать фото» on one's own card; the picture is cropped and shrunk in the browser first. */
function PhotoControls({ user, onChanged }: { user: UserDto; onChanged: () => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null)
  const action = useAction()

  function picked(file: File | undefined) {
    if (input.current) input.current.value = ''
    if (!file) return
    void action.run(async () => {
      await avatarApi.upload(await squareAvatar(file))
      await onChanged()
    })
  }

  function remove() {
    void action.run(async () => {
      await avatarApi.remove()
      await onChanged()
    })
  }

  return (
    <div className="photo-controls" data-help="profile.photo">
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => picked(e.target.files?.[0])} />
      <div className="panel-actions">
        <button type="button" className="chip chip-sm" disabled={action.busy} onClick={() => input.current?.click()}>
          {action.busy ? 'Загружаю…' : user.avatarVersion ? 'Сменить фото' : 'Добавить фото'}
        </button>
        {user.avatarVersion && (
          <button type="button" className="chip chip-sm" disabled={action.busy} onClick={remove}>
            Убрать фото
          </button>
        )}
      </div>
      <ErrorNote error={action.error} />
    </div>
  )
}

interface BodyProps {
  card: EmployeeCardDto
  viewer: UserDto
  lookup: Lookup
  onOpen: (userId: string) => void
  onChanged: Changed
  invite: IssuedInvite | null
  resetField: Ref<HTMLInputElement>
  onInvite: (invite: IssuedInvite | null) => void
  onReset: () => Promise<void>
  onClose: () => void
  selfEmailSlot?: ReactNode
  page: boolean
  onOwnership: (user: UserDto, viewer: UserDto) => void
}

function CardBody({ card, viewer, lookup, onOpen, onChanged, invite, resetField, onInvite, onReset, onClose, selfEmailSlot, page, onOwnership }: BodyProps) {
  const { user, jobTitleHistory, reportIds } = card
  const org = lookup.org
  const isMe = user.id === viewer.id
  const features = useFeatures()
  const manager = user.managerId
  const managerUser = manager ? lookup.users.get(manager) : undefined
  // The name, job title, birthday and schedule go with the profile (right 3 or someone above); manager, department and office with
  // the placement (right 2 or someone above).
  const editProfile = !user.disabled && canEditProfile(org, viewer, user.id)
  const editPlacement = !user.disabled && canEditPlacement(org, viewer, user.id)
  const reports = reportIds.map((id) => findUser(lookup, id))

  const name = <NameRow user={user} viewer={viewer} canEdit={editProfile} onChanged={onChanged} />
  const work = (
    <>
      <Fact label={page ? 'Должность' : 'Роль в компании'}>
        <JobTitleRow user={user} canEdit={editProfile} onChanged={onChanged} />
      </Fact>
      <Fact label={page ? 'Руководитель' : 'Личный руководитель'}>
        <ManagerRow user={user} manager={managerUser} canEdit={editPlacement && user.role !== 'owner'} viewer={viewer} lookup={lookup} onOpen={onOpen} onChanged={onChanged} ownPage={page && isMe} />
      </Fact>
      <PlacementFacts user={user} viewer={viewer} lookup={lookup} canEdit={editPlacement} onChanged={onChanged} unitLabel={page ? 'Отдел' : undefined} />
      <EmployeeStructure user={user} lookup={lookup} canEdit={editPlacement} onChanged={onChanged} />
    </>
  )
  const personal = (
    <>
      <FactRows
        data-help="profile.contacts"
        rows={[
          { label: 'Телефон', value: <ContactRow kind="phone" user={user} isMe={isMe && !user.disabled} onChanged={onChanged} emptyLabel={page ? 'Не указан' : '—'} /> },
          { label: 'Почта', value: <ContactRow kind="email" user={user} isMe={isMe && !user.disabled} onChanged={onChanged} emptyLabel={page ? 'Не указана' : '—'} /> },
        ]}
      />
      {card.canSeeBirthDate && (
        <Fact label="День рождения">
          <BirthDateRow user={user} birthDate={card.birthDate} isMe={isMe && !user.disabled} canEdit={editProfile} onChanged={onChanged} />
        </Fact>
      )}
      <Fact label="График" data-help="profile.schedule">
        <ScheduleRow user={user} isMe={isMe && !user.disabled} canEdit={editProfile} onChanged={onChanged} />
      </Fact>
    </>
  )
  const assignments = <EmployeeHeadAssignments user={user} viewer={viewer} lookup={lookup} onChanged={onChanged} />
  const lastLogin = <Fact label="Последний вход">{user.lastLoginAt ? formatMoment(user.lastLoginAt) : 'входов ещё не было'}</Fact>
  const write = !isMe && !user.disabled && !DEMO && <WriteButton userId={user.id} onClose={onClose} />
  const pulse = canSeePulse(org, viewer, user.id) && <PulseBlock userId={user.id} viewer={viewer} lookup={lookup} />
  const rights = <RightsBlock user={user} viewer={viewer} lookup={lookup} onChanged={onChanged} />
  const reportList = (
    <ul className="card-list">
      {reports.map((report) => (
        <li key={report.id}>
          <button type="button" className={`person-link${report.disabled ? ' is-disabled' : ''}`} onClick={() => onOpen(report.id)}>
            {fullName(report)}
          </button>
          <span className="muted">
            {report.jobTitle && `${page ? '' : ' · '}${report.jobTitle}`}
            {report.disabled && (page && !report.jobTitle ? 'Отключён' : ' · отключён')}
          </span>
        </li>
      ))}
    </ul>
  )
  const telegram = isMe && features.telegram && <TelegramLink botUsername={features.telegram.botUsername} />
  const recovery = isMe && !user.disabled && selfEmailSlot
  const inviteLink = invite && <InviteLinkCard invite={invite} inputRef={resetField} onClose={() => onInvite(null)} />
  const admin = <AdminActions user={user} viewer={viewer} isReport={org.isBelow(user.id, viewer.id)} signInSet={card.signInSet} activeReports={reports.filter((r) => !r.disabled).length} onChanged={onChanged} onInvite={onInvite} onReset={onReset} onOwnership={onOwnership} />
  const history = jobTitleHistory.length > 0 && (
    <section className="panel-section">
      <h3 className="card-subtitle">История ролей</h3>
      <ul className="card-list">
        {jobTitleHistory.map((entry, i) => {
          const author = entry.changedBy ? lookup.users.get(entry.changedBy) : undefined
          return (
            <li key={`${entry.changedAt}-${i}`}>
              <span>{entry.title}</span>
              <span className="muted">
                {' · '}
                {formatDay(entry.changedAt)}
                {author ? ` · записал: ${personName(author)}` : ''}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )

  if (page) return (
    <div className="employee-profile-body">
      {write}
      {inviteLink}
      <div className="employee-profile-grid">
        <ProfileSection title="Личные данные" icon="person">
          <dl className="profile-facts">
            {name}
            {personal}
          </dl>
          {recovery}
          {telegram && <Fold title="Telegram">{telegram}</Fold>}
        </ProfileSection>
        <ProfileSection title="Работа в компании" icon="briefcase"><dl className="profile-facts">{work}</dl></ProfileSection>
        <ProfileSection title="Подчинённые" icon="people" count={reports.length}>
          {reports.length ? reportList : <p className="muted">Нет подчинённых</p>}
        </ProfileSection>
        <div className="employee-profile-extra">
          <ProfileSection title="Руководит отделами" icon="building">
            <div className="profile-assignments">{assignments}</div>
          </ProfileSection>
          <div className="card profile-section profile-extra-details">
            {pulse}
            {rights}
            <dl className="profile-facts profile-last-login">{lastLogin}</dl>
            {history}
            {admin}
          </div>
        </div>
      </div>
    </div>
  )
  return (
    <>
      {write}
      <dl className="card-facts">
        {name}
        {work}
        <Fact label="Руководит отделами">{assignments}</Fact>
        {personal}
        {lastLogin}
      </dl>
      {reports.length > 0 && (
        <section className="panel-section">
          <h3 className="card-subtitle">Подчинённые · {reports.length}</h3>
          {reportList}
        </section>
      )}
      {history}
      {recovery}
      {pulse}
      {telegram}
      {inviteLink}
      {rights}
      {admin}
    </>
  )
}

function ProfileSection({ title, icon, count, children }: { title: string; icon: IconName; count?: number; children: ReactNode }) {
  return (
    <section className="card profile-section">
      <h3 className="profile-section-title"><Icon name={icon} size={19} />{title}{Boolean(count) && <span>{count}</span>}</h3>
      {children}
    </section>
  )
}

function JobTitleRow({ user, canEdit, onChanged }: { user: UserDto; canEdit: boolean; onChanged: Changed }) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(user.jobTitle)
  const action = useAction()

  function save(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      const parsed = JobTitle.safeParse(title)
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      const updated = parsed.data !== user.jobTitle ? await peopleApi.update(user.id, { jobTitle: parsed.data }) : undefined
      setEditing(false)
      await onChanged(updated)
    })
  }

  return (
    <Editable
      editing={editing}
      setEditing={(next) => {
        setTitle(user.jobTitle)
        setEditing(next)
      }}
      canEdit={canEdit}
      value={user.jobTitle || 'Не указана'}
      form={
        <form className="card-inline-form" onSubmit={save} noValidate>
          <input className="input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Роль в компании" />
          <ErrorNote error={action.error} />
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
              Сохранить
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      }
    />
  )
}

interface ManagerRowProps {
  ownPage: boolean
  user: UserDto
  manager: UserDto | undefined
  canEdit: boolean
  viewer: UserDto
  lookup: Lookup
  onOpen: (userId: string) => void
  onChanged: Changed
}

function ManagerRow({ user, manager, canEdit, viewer, lookup, onOpen, onChanged, ownPage }: ManagerRowProps) {
  const [editing, setEditing] = useState(false)
  const [managerId, setManagerId] = useState(manager?.id ?? '')
  const action = useAction()
  const options = managerCandidates([...lookup.users.values()], viewer, user.id)

  function save(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      if (!managerId) throw new FormError('Выберите руководителя.')
      // The new manager's office goes into an empty field only; whoever moves the person may set their office too.
      const officeId = officeAfterManagerChange(user, lookup.users.get(managerId))
      const updated = managerId !== manager?.id ? await peopleApi.update(user.id, officeId ? { managerId, officeId } : { managerId }) : undefined
      setEditing(false)
      await onChanged(updated)
    })
  }

  return (
    <Editable
      editing={editing}
      setEditing={(next) => {
        setManagerId(manager?.id ?? '')
        setEditing(next)
      }}
      canEdit={canEdit}
      value={
        manager ? (
          <button type="button" className="person-link" onClick={() => onOpen(manager.id)}>
            {fullName(manager)}
          </button>
        ) : user.role === 'owner' ? (
          ownPage ? 'Нет, вы собственник' : 'Собственник — выше никого нет'
        ) : (
          'Не указан'
        )
      }
      form={
        <form className="card-inline-form" onSubmit={save} noValidate>
          {/* The row's label «Руководитель» names it: no second one (decision 30.10). */}
          <select className="input" value={managerId} onChange={(e) => setManagerId(e.target.value)} aria-label="Руководитель">
            <option value="">Выберите…</option>
            {options.map((person) => (
              <option key={person.id} value={person.id}>
                {personName(person)}
                {person.jobTitle && ` — ${person.jobTitle}`}
              </option>
            ))}
          </select>
          {!hasRight(viewer, 'set_structure') && <p className="muted">Перевести можно только в своей ветке.</p>}
          <ErrorNote error={action.error} />
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
              Перевести
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      }
    />
  )
}

/** Phone or e-mail: a tel:/mailto: link for everyone, a form for the person themselves. */
function ContactRow({ kind, user, isMe, onChanged, emptyLabel }: { kind: 'phone' | 'email'; user: UserDto; isMe: boolean; onChanged: Changed; emptyLabel: string }) {
  const current = user[kind]
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(current ?? '')
  const action = useAction()
  const label = kind === 'phone' ? 'Телефон' : 'Почта'

  function save(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      const parsed = UpdateMyContactsInput.safeParse({ [kind]: text })
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      const updated = await peopleApi.updateMyContacts(parsed.data)
      setEditing(false)
      await onChanged(updated)
    })
  }

  const value = current ? <a href={kind === 'phone' ? telHref(current) : `mailto:${current}`}>{current}</a> : <span className="muted">{emptyLabel}</span>
  return (
    <Editable
      editing={editing}
      setEditing={(next) => {
        setText(current ?? '')
        setEditing(next)
      }}
      canEdit={isMe}
      value={value}
      form={
        <form className="card-inline-form" onSubmit={save} noValidate>
          <input
            className="input"
            type={kind === 'phone' ? 'tel' : 'email'}
            inputMode={kind === 'phone' ? 'tel' : 'email'}
            maxLength={kind === 'phone' ? 32 : 254}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={label}
          />
          <ErrorNote error={action.error} />
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
              Сохранить
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      }
    />
  )
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']

/** «14 марта» and a muted hint: the age when the year is plausible, otherwise just the year. Date parts are read from the string, no time zones. */
function describeBirthDate(iso: string, now = new Date()): { day: string; hint: string } {
  const [year, month, day] = iso.split('-').map(Number)
  let age = now.getFullYear() - year
  if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) age -= 1
  const hint = age >= 0 && age < 120 ? `${age} ${plural(age, ['год', 'года', 'лет'])}` : `${year} год`
  return { day: `${day} ${MONTHS[month - 1]}`, hint }
}

/** The birthday: shown to those who may see it; the person (via own contacts) and those who may edit the card can change it. */
function BirthDateRow({
  user,
  birthDate,
  isMe,
  canEdit,
  onChanged,
}: {
  user: UserDto
  birthDate: string | null
  isMe: boolean
  canEdit: boolean
  onChanged: Changed
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(birthDate ?? '')
  const action = useAction()

  function save(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      const parsed = UpdateMyContactsInput.safeParse({ birthDate: text })
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      const updated = isMe ? await peopleApi.updateMyContacts(parsed.data) : await peopleApi.update(user.id, parsed.data)
      setEditing(false)
      await onChanged(updated)
    })
  }

  const shown = birthDate ? describeBirthDate(birthDate) : null
  return (
    <Editable
      editing={editing}
      setEditing={(next) => {
        setText(birthDate ?? '')
        setEditing(next)
      }}
      canEdit={isMe || canEdit}
      value={
        shown ? (
          <>
            {shown.day} <span className="muted">· {shown.hint}</span>
          </>
        ) : (
          <span className="muted">Не указан</span>
        )
      }
      form={
        <form className="card-inline-form" onSubmit={save} noValidate>
          <input className="input" type="date" value={text} onChange={(e) => setText(e.target.value)} aria-label="День рождения" />
          <ErrorNote error={action.error} />
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
              Сохранить
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      }
    />
  )
}

const DEFAULT_SCHEDULE: WorkSchedule = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', format: 'office' }

/** The work schedule: seen by all; the person and those who may edit the card (same rule as the birthday) change it. */
function ScheduleRow({ user, isMe, canEdit, onChanged }: { user: UserDto; isMe: boolean; canEdit: boolean; onChanged: Changed }) {
  const current = user.workSchedule
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<WorkSchedule>(current ?? DEFAULT_SCHEDULE)
  const action = useAction()

  function toggleDay(day: number) {
    const days = draft.days.includes(day) ? draft.days.filter((d) => d !== day) : [...draft.days, day]
    setDraft({ ...draft, days })
  }

  async function persist(workSchedule: WorkSchedule | null) {
    const updated = isMe ? await peopleApi.updateMyContacts({ workSchedule }) : await peopleApi.update(user.id, { workSchedule })
    setEditing(false)
    await onChanged(updated)
  }

  function save(e: FormEvent) {
    e.preventDefault()
    void action.run(async () => {
      const parsed = WorkSchedule.safeParse(draft)
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      await persist(parsed.data)
    })
  }

  return (
    <Editable
      editing={editing}
      setEditing={(next) => {
        setDraft(current ?? DEFAULT_SCHEDULE)
        action.clear()
        setEditing(next)
      }}
      canEdit={isMe || canEdit}
      value={current ? formatSchedule(current) : <span className="muted">Не указан</span>}
      form={
        <form className="card-inline-form" onSubmit={save} noValidate>
          <div className="schedule-days" role="group" aria-label="Рабочие дни">
            {DAY_LABELS.map((label, i) => (
              <button
                key={label}
                type="button"
                className={`chip chip-sm schedule-day${draft.days.includes(i + 1) ? ' is-active' : ''}`}
                aria-pressed={draft.days.includes(i + 1)}
                onClick={() => toggleDay(i + 1)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="schedule-times">
            <input className="input" type="time" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} aria-label="Начало дня" />
            <span aria-hidden="true">–</span>
            <input className="input" type="time" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} aria-label="Конец дня" />
          </div>
          <select className="input" value={draft.format} onChange={(e) => setDraft({ ...draft, format: e.target.value as WorkFormat })} aria-label="Формат работы">
            {WORK_FORMATS.map((format) => (
              <option key={format} value={format}>
                {WORK_FORMAT_LABELS[format]}
              </option>
            ))}
          </select>
          <ErrorNote error={action.error} />
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={action.busy}>
              Сохранить
            </button>
            {current && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={action.busy} onClick={() => void action.run(() => persist(null))}>
                Очистить
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      }
    />
  )
}
