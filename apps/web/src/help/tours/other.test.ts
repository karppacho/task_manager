import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_RIGHT_KEYS, HELP_CATALOG, type AdminRight, type HelpCaps } from '@task-manager/shared/model'
import { ADMIN_TABS } from '../../admin/tabs'
import { everyTourContext, fakeTourContext } from '../engine/testing'
import { anchorNames, type TourContext, type TourDefinition } from '../engine/types'
import { pushDevice } from './device'
import { TOURS } from './index'
import { otherTours } from './other'
import { OUTSIDE_TASK } from './steps'

const tour = (id: string): TourDefinition => {
  const found = otherTours.find((item) => item.id === id)
  if (!found) throw new Error(`no tour ${id}`)
  return found
}
const steps = (id: string, ctx: TourContext) => tour(id).steps(ctx)
const ids = (id: string, ctx: TourContext) => steps(id, ctx).map((step) => step.id)

const caps = (over: Partial<HelpCaps>): HelpCaps => ({ ...fakeTourContext().caps, ...over })
/** Holders of some rights (not the owner): «Администрирование» is in their menu. */
const withRights = (...rights: AdminRight[]): Partial<TourContext> => ({
  me: { ...fakeTourContext().me, rights }, caps: caps({ isAdmin: true, rights }), showAdmin: true,
})
const OWNER: Partial<TourContext> = {
  me: { ...fakeTourContext().me, role: 'owner', isAdmin: true },
  caps: caps({ isAdmin: true, isOwner: true, hasReports: true, rights: ADMIN_RIGHT_KEYS }),
  showPulse: true, showAdmin: true, placesVisible: true,
}
const WORKER: Partial<TourContext> = {}

/** From «Помощь», where «Показать» is tapped: a desktop and a phone (the menu behind «≡»). */
const fromHelp = (over: Partial<TourContext> = {}) => fakeTourContext({ section: 'help', ...over })
const fromHelpOnPhone = (over: Partial<TourContext> = {}) => fakeTourContext({ section: 'help', phone: true, ...over })

const IDS = [
  'notices-all',
  'notices-digest',
  'notices-required',
  'start-install-phone',
  'start-enable-push',
  'start-no-notifications',
  'start-logout',
  'telegram-connect',
  'telegram-disconnect',
  'rating-how',
  'rating-top5-poll',
  'roadmap-what',
  'admin-what',
  'admin-rights',
  'admin-places',
  'admin-disabled',
  'admin-groups',
  'admin-journal',
]
const ADMIN_IDS = IDS.filter((id) => id.startsWith('admin-'))
const OUTSIDE_ONLY = IDS.filter((id) => !ADMIN_IDS.includes(id) && !id.startsWith('telegram-') && id !== 'start-install-phone')
/** The right each question of the admin topic waits for: the catalog's, so a change there shows here. */
const rightOf = (id: string): AdminRight | undefined => HELP_CATALOG.find((item) => item.id === id)?.right

/** A device as the browser tells of it (the facts device.ts reads). */
function device(spec: { ua?: string; permission?: NotificationPermission; push?: boolean; standalone?: boolean; touch?: number; coarse?: boolean }) {
  const push = spec.push ?? true
  vi.stubGlobal('navigator', { userAgent: spec.ua ?? 'Mozilla/5.0 (X11; Linux x86_64) Chrome/156', maxTouchPoints: spec.touch ?? 0, ...(push ? { serviceWorker: {} } : {}), ...(spec.standalone ? { standalone: true } : {}) })
  // matchMedia: the installed app (display-mode) and a touch screen (pointer) are what device.ts asks it.
  const matchMedia = (query: string) => ({ matches: query.includes('pointer: coarse') ? spec.coarse === true : false })
  vi.stubGlobal('window', { ...(push ? { PushManager: class {}, Notification: {} } : {}), matchMedia })
  if (push) vi.stubGlobal('Notification', { permission: spec.permission ?? 'default' })
}
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 11; Redmi 8) AppleWebKit/537.36 Chrome/87.0 Mobile Safari/537.36'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('the tours of notifications, «Настройки», Telegram, «Рейтинг», «Роадмап» and «Администрирование»', () => {
  it('are the eighteen questions with «Показать»', () => {
    expect(otherTours.map((item) => item.id)).toEqual(IDS)
    const questions = new Set(HELP_CATALOG.map((item) => item.id))
    for (const id of IDS) {
      expect(questions.has(id), id).toBe(true)
      expect(TOURS[id], id).toEqual([tour(id)])
    }
  })

  it('leave the text-only questions of their topics without one', () => {
    // Signing in and forgetting the password have no screen to point at; the overview is the engine's own.
    for (const id of ['start-login', 'start-forgot-password']) expect(TOURS[id], id).toBeUndefined()
  })

  it('run outside an open card (the page and the menu are behind it), and say so there', () => {
    const open = { openTaskId: 'T-1' }
    for (const id of OUTSIDE_ONLY)
      for (const who of [WORKER, OWNER]) {
        expect(tour(id).available?.(fakeTourContext(who)), id).toBe(true)
        expect(tour(id).available?.(fakeTourContext({ ...who, ...open })), id).toBe(OUTSIDE_TASK)
      }
  })

  it('Telegram: only where the server has the bot; without it the line says so', () => {
    for (const id of ['telegram-connect', 'telegram-disconnect']) {
      expect(tour(id).available?.(fakeTourContext({ telegram: true })), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext({ telegram: true, openTaskId: 'T-1' })), id).toBe(OUTSIDE_TASK)
      const without = tour(id).available?.(fakeTourContext({ telegram: false }))
      expect(typeof without, id).toBe('string')
      expect(without, id).toContain('Telegram')
    }
  })

  it('the way to install: shown unless the app is installed already (then there is no card of installing)', () => {
    device({})
    expect(tour('start-install-phone').available?.(fakeTourContext())).toBe(true)
    expect(tour('start-install-phone').available?.(fakeTourContext({ openTaskId: 'T-1' }))).toBe(OUTSIDE_TASK)
    device({ standalone: true })
    expect(tour('start-install-phone').available?.(fakeTourContext())).toContain('уже установлено')
    // Over an open card the first thing to say is where to start.
    expect(tour('start-install-phone').available?.(fakeTourContext({ openTaskId: 'T-1' }))).toBe(OUTSIDE_TASK)
  })

  it('«Администрирование»: each question only for the holders of the right it stands behind (help.ts)', () => {
    for (const id of ADMIN_IDS) {
      const right = rightOf(id)
      expect(tour(id).available?.(fakeTourContext(WORKER)), id).toBe(false)
      expect(tour(id).available?.(fakeTourContext(OWNER)), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext({ ...OWNER, openTaskId: 'T-1' })), id).toBe(OUTSIDE_TASK)
      if (right) {
        // Someone with every other right but this one has no «Показать» (and no question) there.
        const others = ADMIN_RIGHT_KEYS.filter((key) => key !== right)
        expect(tour(id).available?.(fakeTourContext(withRights(...others))), id).toBe(false)
        expect(tour(id).available?.(fakeTourContext(withRights(right))), id).toBe(true)
      }
    }
    // «Что есть в разделе?» is for whoever has the section at all.
    expect(rightOf('admin-what')).toBeUndefined()
    expect(tour('admin-what').available?.(fakeTourContext(withRights('block')))).toBe(true)
  })
})

describe('notifications and «Настройки»', () => {
  it('notices-all: the bell opens the list (a «переход»), then an item and the two buttons — explained', () => {
    for (const ctx of [fromHelp(), fromHelpOnPhone(), fakeTourContext({ section: 'settings' })]) expect(ids('notices-all', ctx)).toEqual(['to-feed', 'list', 'actions'])
    const [bell, list, actions] = steps('notices-all', fromHelp())
    expect(bell).toMatchObject({ kind: 'go', anchor: 'nav.bell' })
    expect(bell!.to).toBeUndefined()
    expect(list).toMatchObject({ kind: 'explain' })
    expect(anchorNames(list!)).toEqual(['notices.item', 'notices.empty'])
    expect(actions).toMatchObject({ kind: 'explain', anchor: 'notices.actions' })
  })

  it('notices-digest and notices-required: the way to «Настройки», then the rows of the examples', () => {
    expect(ids('notices-digest', fromHelp())).toEqual(['to-settings', 'prefs', 'digest'])
    expect(ids('notices-digest', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'prefs', 'digest'])
    expect(ids('notices-digest', fakeTourContext({ section: 'settings' }))).toEqual(['prefs', 'digest'])
    expect(ids('notices-required', fromHelp())).toEqual(['to-settings', 'required', 'optional'])
    expect(ids('notices-required', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'required', 'optional'])
    expect(steps('notices-digest', fromHelp()).map((step) => anchorNames(step)[0])).toEqual(['nav.settings', 'settings.prefs', 'settings.row-optional'])
    expect(steps('notices-required', fromHelp()).map((step) => anchorNames(step)[0])).toEqual(['nav.settings', 'settings.row-required', 'settings.row-optional'])
  })

  it('start-enable-push (ТЗ §9): the bell, then the card of this device', () => {
    device({})
    expect(ids('start-enable-push', fromHelp())).toEqual(['bell', 'to-settings', 'device'])
    expect(ids('start-enable-push', fromHelpOnPhone())).toEqual(['bell', 'menu', 'to-settings', 'device'])
    expect(ids('start-enable-push', fakeTourContext({ section: 'settings' }))).toEqual(['bell', 'device'])
    const [bell, , device_] = steps('start-enable-push', fromHelp())
    expect(bell).toMatchObject({ kind: 'explain', anchor: 'nav.bell' })
    expect(device_).toMatchObject({ kind: 'explain', anchor: 'settings.push' })
  })

  it('start-no-notifications: the bell, the card of this device, the choice of what is sent', () => {
    device({})
    expect(ids('start-no-notifications', fromHelp())).toEqual(['bell', 'to-settings', 'device', 'prefs'])
    expect(ids('start-no-notifications', fromHelpOnPhone())).toEqual(['bell', 'menu', 'to-settings', 'device', 'prefs'])
    expect(steps('start-no-notifications', fromHelp()).map((step) => anchorNames(step)[0])).toEqual(['nav.bell', 'nav.settings', 'settings.push', 'settings.prefs'])
  })

  it('the text of the card follows what the browser says of this device', () => {
    const text = (id: string) => steps(id, fromHelp()).find((step) => step.id === 'device')!.body
    device({ ua: IPHONE, touch: 5 })
    expect(pushDevice()).toBe('ios-install')
    expect(text('start-enable-push')).toContain('Нужно установить приложение')
    expect(text('start-no-notifications')).toContain('Нужно установить приложение')
    device({ push: false })
    expect(pushDevice()).toBe('unsupported')
    expect(text('start-enable-push')).toContain('Не поддерживается')
    device({ permission: 'denied' })
    expect(pushDevice()).toBe('denied')
    expect(text('start-enable-push')).toContain('Запрещено в браузере')
    expect(text('start-no-notifications')).toContain('Запрещено в браузере')
    device({ permission: 'default' })
    expect(pushDevice()).toBe('default')
    expect(text('start-enable-push')).toContain('«Включить уведомления»')
    device({ permission: 'granted' })
    expect(pushDevice()).toBe('granted')
    expect(text('start-enable-push')).toContain('этого мало')
    // An allowed browser is not yet a working push: the card says «Включены…», the text does not pretend to know it.
    expect(text('start-enable-push')).not.toMatch(/пуши работают/i)
    expect(text('start-no-notifications')).toContain('Прислать тестовое')
    // The home-screen app of an iPhone can have push: not the «установить» line.
    device({ ua: IPHONE, touch: 5, standalone: true, permission: 'default' })
    expect(pushDevice()).toBe('default')
    // The test site has no server.
    vi.stubEnv('VITE_DEMO', '1')
    expect(pushDevice()).toBe('demo')
    expect(text('start-enable-push')).toContain('На тестовом сайте')
  })

  it('does not fail where there is no browser around it (the tests of the engine start every tour)', () => {
    vi.unstubAllGlobals()
    for (const id of IDS) for (const ctx of everyTourContext()) expect(() => steps(id, ctx), id).not.toThrow()
  })

  it('start-install-phone: the way to the card; on a phone that can install, the link of the menu first', () => {
    device({})
    expect(ids('start-install-phone', fromHelp())).toEqual(['to-settings', 'install'])
    expect(ids('start-install-phone', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'install'])
    expect(ids('start-install-phone', fakeTourContext({ section: 'settings' }))).toEqual(['install'])
    device({ ua: ANDROID, touch: 5 })
    expect(ids('start-install-phone', fromHelpOnPhone())).toEqual(['menu', 'menu-install', 'to-settings', 'install'])
    expect(ids('start-install-phone', fromHelp())).toEqual(['to-settings', 'install'])
    expect(ids('start-install-phone', fakeTourContext({ section: 'settings', phone: true }))).toEqual(['install'])
    const link = steps('start-install-phone', fromHelpOnPhone()).find((step) => step.id === 'menu-install')
    expect(link).toMatchObject({ kind: 'explain', anchor: 'menu.install' })
    device({ ua: IPHONE, touch: 5 })
    expect(ids('start-install-phone', fromHelpOnPhone())).toEqual(['menu', 'menu-install', 'to-settings', 'install', 'install-home-screen'])
  })

  it('start-install-phone: the card says how on this very phone', () => {
    const body = () => steps('start-install-phone', fromHelp()).filter((step) => step.id.startsWith('install')).map((step) => step.body).join(' ')
    device({ ua: IPHONE, touch: 5 })
    expect(body()).toContain('На iPhone')
    expect(body()).toContain('«На экран «Домой»»')
    expect(steps('start-install-phone', fromHelp()).filter((step) => step.image).map((step) => step.image!.src)).toEqual([
      expect.stringContaining('iphone2'), expect.stringContaining('iphone1'),
    ])
    device({ ua: ANDROID, touch: 5 })
    expect(body()).toContain('На Android')
    expect(body()).toContain('«Установить приложение»')
    expect(body()).not.toContain('Safari')
    expect(steps('start-install-phone', fromHelp()).find((step) => step.id === 'install')!.image?.src).toContain('android')
    // A computer: the card there is for the browser it is in, the two phones are told of in a line each.
    device({})
    expect(body()).toContain('Карточка подскажет')
    expect(body()).toContain('На iPhone')
    expect(body()).toContain('на Android')
  })

  it('start-logout: the menu of a phone is opened first; the two buttons are only explained', () => {
    expect(ids('start-logout', fromHelp())).toEqual(['logout'])
    expect(ids('start-logout', fromHelpOnPhone())).toEqual(['menu', 'logout'])
    expect(steps('start-logout', fromHelpOnPhone())[0]).toMatchObject({ kind: 'go', anchor: 'nav.menu' })
    expect(steps('start-logout', fromHelp()).at(-1)).toMatchObject({ kind: 'explain', anchor: 'menu.logout' })
  })
})

describe('Telegram', () => {
  it('opens notification settings before explaining Telegram delivery and connection', () => {
    expect(ids('telegram-connect', fromHelp())).toEqual(['to-settings', 'to-notifications', 'prefs-telegram', 'telegram'])
    expect(ids('telegram-connect', fakeTourContext({ section: 'settings' }))).toEqual(['to-notifications', 'prefs-telegram', 'telegram'])
    expect(ids('telegram-connect', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'to-notifications', 'prefs-telegram', 'telegram'])
    const steps_ = steps('telegram-connect', fromHelp())
    expect(steps_.map((step) => [step.kind, ...anchorNames(step)])).toEqual([
      ['go', 'nav.settings'],
      ['go', 'nav.settings-notifications'],
      ['explain', 'settings.row-telegram'],
      ['explain', 'profile.telegram'],
    ])
  })

  it('opens the same notification tab for disconnection', () => {
    expect(ids('telegram-disconnect', fromHelp())).toEqual(['to-settings', 'to-notifications', 'telegram'])
    expect(ids('telegram-disconnect', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'to-notifications', 'telegram'])
    expect(steps('telegram-disconnect', fromHelp()).at(-1)).toMatchObject({ kind: 'explain', anchor: 'profile.telegram' })
  })

  it('the buttons «Подключить Telegram», «Отключить» and «Прислать тестовое» are only named, never lit as a «переход»', () => {
    for (const id of ['telegram-connect', 'telegram-disconnect'])
      for (const ctx of [fromHelp(), fromHelpOnPhone()])
        for (const step of steps(id, ctx).filter((item) => item.kind === 'go')) expect(anchorNames(step), `${id}/${step.id}`).not.toContain('profile.telegram')
  })
})

describe('«Рейтинг» and «Роадмап»', () => {
  it('enters Pulse and opens its Rating tab before explaining the period and rules', () => {
    expect(ids('rating-how', fromHelp())).toEqual(['to-pulse', 'to-pulse-rating', 'period', 'rules'])
    expect(ids('rating-how', fromHelpOnPhone())).toEqual(['menu', 'to-pulse', 'to-pulse-rating', 'period', 'rules'])
    for (const section of ['pulse', 'rating'] as const) {
      expect(ids('rating-how', fakeTourContext({ section }))).toEqual(['to-pulse-rating', 'period', 'rules'])
    }
    const [page, tab, period, rules] = steps('rating-how', fromHelp())
    expect(page).toMatchObject({ kind: 'go', to: 'pulse', anchor: 'nav.pulse' })
    expect(tab).toMatchObject({ kind: 'go', anchor: 'nav.pulse-rating' })
    expect(tab?.to).toBeUndefined()
    expect(period).toMatchObject({ kind: 'explain', anchor: 'rating.period' })
    expect(rules).toMatchObject({ kind: 'explain', anchor: 'rating.info' })
    expect(rules?.body).toContain('«Как начисляются баллы»')
  })

  it('explains the poll after opening the Rating tab without touching the vote', () => {
    expect(ids('rating-top5-poll', fromHelp())).toEqual(['to-pulse', 'to-pulse-rating', 'poll'])
    expect(ids('rating-top5-poll', fromHelpOnPhone())).toEqual(['menu', 'to-pulse', 'to-pulse-rating', 'poll'])
    expect(ids('rating-top5-poll', fakeTourContext({ section: 'pulse' }))).toEqual(['to-pulse-rating', 'poll'])
    const poll = steps('rating-top5-poll', fromHelp()).at(-1)
    expect(poll).toMatchObject({ kind: 'explain', anchor: 'rating.poll' })
    expect(poll?.ifPresent).toBeUndefined()
    expect(poll?.body).toContain('«Голосовать»')
    expect(poll?.body).toContain('в среду в 12:00')
  })

  it('roadmap-what: a row, the three controls, the buttons of the scale — nothing tapped', () => {
    expect(ids('roadmap-what', fromHelp())).toEqual(['to-roadmap', 'row', 'toolbar', 'nav'])
    expect(ids('roadmap-what', fromHelpOnPhone())).toEqual(['menu', 'to-roadmap', 'row', 'toolbar', 'nav'])
    expect(ids('roadmap-what', fakeTourContext({ section: 'roadmap' }))).toEqual(['row', 'toolbar', 'nav'])
    expect(steps('roadmap-what', fromHelp()).map((step) => anchorNames(step)[0])).toEqual(['nav.roadmap', 'roadmap.label', 'roadmap.toolbar', 'roadmap.nav'])
  })

  it('roadmap-what: the drag of a due day is said of a pointer only — not of a phone, nor of a touch screen of any width', () => {
    const row = (ctx: TourContext) => steps('roadmap-what', ctx).find((step) => step.id === 'row')!.body
    device({})
    expect(row(fromHelp())).toContain('Слева — закреплённое название')
    expect(row(fromHelp())).toContain('потянуть')
    expect(row(fromHelpOnPhone())).toContain('Слева — закреплённое название')
    expect(row(fromHelpOnPhone())).not.toContain('потянуть')
    expect(row(fromHelpOnPhone())).toContain('листают вбок')
    // A tablet: the layout of a computer, the hands of a phone.
    device({ coarse: true })
    expect(row(fromHelp())).toContain('Слева — закреплённое название')
    expect(row(fromHelp())).not.toContain('потянуть')
    expect(row(fromHelp())).toContain('листают вбок')
  })
})

describe('«Администрирование»', () => {
  const only = (right: AdminRight) => withRights(right)

  it('admin-what: the tabs the person has, and the journal where they have it', () => {
    expect(ids('admin-what', fromHelp(OWNER))).toEqual(['to-admin', 'tabs', 'journal'])
    expect(ids('admin-what', fromHelpOnPhone(OWNER))).toEqual(['menu', 'to-admin', 'tabs', 'journal'])
    const tabs = steps('admin-what', fromHelp(OWNER)).find((step) => step.id === 'tabs')!
    expect(tabs).toMatchObject({ kind: 'explain', anchor: 'admin.tabs' })
    for (const tab of ADMIN_TABS) expect(tabs.body, tab.id).toContain(`«${tab.label}»`)
    // The new registry comes before the existing tab even for someone who only blocks; no journal is granted.
    expect(ids('admin-what', fromHelp(only('block')))).toEqual(['to-admin', 'tabs'])
    expect(steps('admin-what', fromHelp(only('block'))).at(-1)).toMatchObject({ anchor: 'admin.tabs' })
    expect(steps('admin-what', fromHelp(only('block'))).at(-1)!.body).toContain('Отключённые')
    // Two tabs: the journal and the rights, from one right.
    const two = steps('admin-what', fromHelp(only('grant_rights')))
    expect(two.map((step) => step.id)).toEqual(['to-admin', 'tabs', 'journal'])
    expect(two[1]!.body).toContain('«Права отделов»')
    expect(two[1]!.body).not.toContain('«Группы»')
    expect(two[1]!.body).not.toContain('«Настройки направлений»')
  })

  it('every tab tour: the way to «Администрирование», its tab (a «переход» that only switches), then what the tab holds', () => {
    expect(ids('admin-rights', fromHelp(OWNER))).toEqual(['to-admin', 'to-tab', 'person', 'unit'])
    expect(ids('admin-places', fromHelp(OWNER))).toEqual(['to-admin', 'to-tab', 'add', 'row', 'fill'])
    expect(ids('admin-disabled', fromHelp(OWNER))).toEqual(['to-admin', 'to-tab', 'intro', 'row'])
    expect(ids('admin-groups', fromHelp(OWNER))).toEqual(['to-admin', 'to-tab', 'row', 'deleted'])
    expect(ids('admin-journal', fromHelp(OWNER))).toEqual(['to-admin', 'to-tab', 'filter', 'entry'])
    expect(ids('admin-places', fromHelpOnPhone(OWNER))).toEqual(['menu', 'to-admin', 'to-tab', 'add', 'row', 'fill'])
    expect(ids('admin-places', fakeTourContext({ section: 'admin', ...OWNER }))).toEqual(['to-tab', 'add', 'row', 'fill'])
    const tabOf = { 'admin-rights': 'rights', 'admin-places': 'places', 'admin-disabled': 'disabled', 'admin-groups': 'groups', 'admin-journal': 'journal' }
    for (const [id, tab] of Object.entries(tabOf)) {
      const step = steps(id, fromHelp(OWNER)).find((item) => item.id === 'to-tab')!
      expect(step, id).toMatchObject({ kind: 'go', anchor: `nav.admin-${tab}` })
      expect(step.to, id).toBeUndefined()
      expect(step.title, id).toContain(ADMIN_TABS.find((item) => item.id === tab)!.label)
    }
  })

  it('keeps a switch from the new registry to each existing authorized tab', () => {
    expect(ids('admin-disabled', fromHelp(only('block')))).toEqual(['to-admin', 'to-tab', 'intro', 'row'])
    expect(ids('admin-groups', fromHelp(only('manage_groups')))).toEqual(['to-admin', 'to-tab', 'row', 'deleted'])
    expect(ids('admin-places', fromHelp(only('manage_units')))).toEqual(['to-admin', 'to-tab', 'add', 'row', 'fill'])
    // Right 10 gives two tabs (rights and the journal): a switch there is.
    expect(ids('admin-rights', fromHelp(only('grant_rights')))).toEqual(['to-admin', 'to-tab', 'person', 'unit'])
  })

  it('admin-rights says where a person’s rights are, and opens no card to show it', () => {
    const person = steps('admin-rights', fromHelp(OWNER)).find((step) => step.id === 'person')!
    expect(person.body).toContain('Права администратора')
    expect(anchorNames(person)).toEqual(['admin.rights-intro'])
    for (const id of ADMIN_IDS) for (const step of steps(id, fromHelp(OWNER))) expect(anchorNames(step), `${id}/${step.id}`).not.toContain('nav.me')
  })

  it('each tab of the page has its button to tap, named like the tour names it', () => {
    const page = readFileSync(join(fileURLToPath(new URL('../../admin', import.meta.url)), 'AdminPage.tsx'), 'utf8')
    for (const tab of ADMIN_TABS) expect(page, tab.id).toContain(`anchor: 'nav.admin-${tab.id}'`)
  })
})

describe('every step of these tours', () => {
  const contexts = (): TourContext[] => [
    ...everyTourContext(),
    ...(['settings', 'rating', 'roadmap', 'admin'] as const).flatMap((section) => [fakeTourContext({ section, ...OWNER }), fakeTourContext({ section, phone: true, ...OWNER })]),
    fromHelp(withRights('block')),
    fromHelpOnPhone(withRights('block')),
    fromHelp(withRights('grant_rights')),
  ]
  const all = () => IDS.flatMap((id) => contexts().flatMap((ctx) => steps(id, ctx).map((step) => ({ id, step }))))

  it('points at something on the screen (no step is plain text)', () => {
    const found = all()
    expect(found.length).toBeGreaterThan(500)
    for (const { id, step } of found) expect(anchorNames(step).length, `${id}/${step.id}`).toBeGreaterThan(0)
  })

  it('taps only what only navigates: the menu, a section, a tab, the bell (it opens the list), one’s own name', () => {
    const allowed = new Set(['nav.menu', 'nav.settings', 'nav.settings-notifications', 'nav.pulse', 'nav.pulse-rating', 'nav.roadmap', 'nav.admin', 'nav.bell', ...ADMIN_TABS.map((tab) => `nav.admin-${tab.id}`)])
    for (const { id, step } of all().filter((item) => item.step.kind === 'go')) for (const name of anchorNames(step)) expect(allowed.has(name), `${id}/${step.id}: ${name}`).toBe(true)
  })

  it('never taps a button that writes or asks the phone: those are explained', () => {
    const writes = /^(settings|notices|profile|menu|rating|roadmap|admin)\./
    for (const { id, step } of all().filter((item) => item.step.kind === 'go')) for (const name of anchorNames(step)) expect(name, `${id}/${step.id}`).not.toMatch(writes)
    // The few steps that point at a button of those the tour must not tap are explanations.
    for (const { id, step } of all().filter((item) => anchorNames(item.step).some((name) => ['settings.push', 'settings.install', 'menu.install', 'menu.logout', 'rating.info', 'profile.telegram', 'notices.actions'].includes(name))))
      expect(step.kind, `${id}/${step.id}`).toBe('explain')
  })

  it('never points at a task or a chat, and never at the header of «Отделы» in the menu', () => {
    for (const { id, step } of all()) for (const name of anchorNames(step)) expect(name, `${id}/${step.id}`).not.toMatch(/^(task|chats?|people|menu\.units)\b/)
  })

  it('has a short text of its own, without the names of the code', () => {
    for (const { id, step } of all()) {
      expect(step.title.trim().length, `${id}/${step.id}`).toBeGreaterThan(0)
      expect(step.body.trim().length, `${id}/${step.id}`).toBeGreaterThan(0)
      expect(step.body.length, `${id}/${step.id}`).toBeLessThanOrEqual(360)
      expect(`${step.title} ${step.body}`, `${id}/${step.id}`).not.toMatch(/\b(API|data-help|anchor|class|nav\.|settings\.|notices\.|rating\.|roadmap\.|admin\.|profile\.|menu\.)/)
    }
  })

  it('is no longer than a tour of this size should be (a phone adds the menu steps)', () => {
    for (const id of IDS) for (const ctx of contexts()) expect(steps(id, ctx).length, id).toBeLessThanOrEqual(7)
  })
})

// The names of buttons and fields in the texts are those on the screen: a renamed button breaks this, not the tour silently.
describe('the names in the texts', () => {
  const SRC = fileURLToPath(new URL('../..', import.meta.url))
  const SHARED = fileURLToPath(new URL('../../../../../packages/shared/src', import.meta.url))
  // Said by the bot, the server or the phone, not by a screen of this code; or one form of a name written by a case.
  const NOT_NAMES = new Set(['Открыть @…', 'Готово', 'Сводка за день', 'Тестовое уведомление', 'Запустить'])

  function codeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return path.endsWith(join('help', 'tours')) ? [] : codeFiles(path)
      return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
    })
  }

  it('are in the code of the app', () => {
    const code = [...codeFiles(SRC), ...codeFiles(SHARED)].map((file) => readFileSync(file, 'utf8')).join('\n')
    const names = new Set<string>()
    const states: Partial<Parameters<typeof device>[0]>[] = [{}, { ua: IPHONE, touch: 5 }, { ua: ANDROID, touch: 5 }, { push: false }, { permission: 'denied' }, { permission: 'granted' }]
    for (const state of states) {
      device(state)
      for (const id of IDS)
        for (const ctx of [fromHelp(OWNER), fromHelpOnPhone(OWNER), fakeTourContext({ section: 'settings', ...OWNER }), fromHelp(withRights('block'))]) {
          for (const step of steps(id, ctx)) for (const match of `${step.title} ${step.body}`.matchAll(/«([^»]+)»/g)) names.add(match[1]!)
        }
    }
    for (const definition of otherTours) for (const match of `${definition.fallback?.title ?? ''} ${definition.fallback?.body ?? ''}`.matchAll(/«([^»]+)»/g)) names.add(match[1]!)
    // The lines that stand in place of «Показать» (the one for an open card is the engine's own, steps.ts).
    device({ standalone: true })
    for (const text of [tour('start-install-phone').available?.(fakeTourContext()), tour('telegram-connect').available?.(fakeTourContext({ telegram: false }))])
      if (typeof text === 'string') for (const match of text.matchAll(/«([^»]+)»/g)) names.add(match[1]!)
    expect(names.size).toBeGreaterThan(60)
    expect([...names].filter((name) => !NOT_NAMES.has(name) && !code.includes(name))).toEqual([])
  })
})
