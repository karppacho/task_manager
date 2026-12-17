import { afterEach, describe, expect, it, vi } from 'vitest'
import { BASICS_STEP_IDS, HELP_CATALOG } from '@task-manager/shared/model'
import { everyTourContext, fakeTourContext } from '../engine/testing'
import { anchorNames, type TourContext } from '../engine/types'
import { BASICS_CHAPTERS, basicsTour, chapterTitle } from './basics'
import { TOURS } from './index'

const ids = (ctx: TourContext, from?: string) => basicsTour.steps(ctx, from).map((step) => step.id)

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/156.0 Mobile Safari/537.36'

function installDevice(ua: string, standalone = false, iosStandalone = false) {
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: 5, standalone: iosStandalone })
  vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: standalone && query === '(display-mode: standalone)' }) })
}

describe('the tours of «Помощь»', () => {
  it('are named after questions of the catalog (and the overview, and the trial one)', () => {
    const questions = new Set(HELP_CATALOG.map((item) => item.id))
    for (const id of Object.keys(TOURS)) expect(questions.has(id) || id === 'basics' || id === 'test', id).toBe(true)
    for (const [id, variants] of Object.entries(TOURS)) {
      expect(variants.length, id).toBeGreaterThan(0)
      // A variant is the question's own tour, or the overview behind «Как пройти обзор приложения ещё раз?».
      for (const tour of variants) expect(tour.id === id || (id === 'start-overview' && tour.id === 'basics'), id).toBe(true)
    }
  })

  it('give every step of a tour its own id', () => {
    for (const variants of Object.values(TOURS))
      for (const tour of variants)
        for (const ctx of everyTourContext()) {
          const steps = tour.steps(ctx).map((step) => step.id)
          expect(new Set(steps).size, tour.id).toBe(steps.length)
        }
  })
})

describe('the first-entry overview', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  /** A full run, and one going on from the first step of every chapter. */
  const runs = (ctx: TourContext) => [basicsTour.steps(ctx), ...BASICS_CHAPTERS.map((chapter) => basicsTour.steps(ctx, chapter.ids[0]))]

  it('is not offered over an open card: the page and the menu are behind it', () => {
    expect(basicsTour.available?.(fakeTourContext())).toBe(true)
    expect(typeof basicsTour.available?.(fakeTourContext({ openTaskId: 'T-1' }))).toBe('string')
  })

  it('uses only the steps the server keeps, each in one chapter, and each step in its own chapter', () => {
    const owners = new Map<string, string>()
    for (const chapter of BASICS_CHAPTERS) for (const id of chapter.ids) owners.set(id, owners.has(id) ? 'twice' : chapter.title)
    expect([...owners.keys()].sort()).toEqual([...BASICS_STEP_IDS].sort())
    expect([...owners.values()]).not.toContain('twice')
    // Collected, then compared once: thousands of steps.
    const strays = new Set<string>()
    for (const ctx of everyTourContext())
      for (const steps of runs(ctx)) for (const step of steps) if (step.chapter !== owners.get(step.id)) strays.add(`${step.id} in ${step.chapter}`)
    expect([...strays]).toEqual([])
  })

  it('gives every step its own id, going on from any chapter too', () => {
    const repeated = everyTourContext().flatMap((ctx) => runs(ctx).filter((steps) => new Set(steps.map((step) => step.id)).size !== steps.length))
    expect(repeated).toEqual([])
  })

  it('keeps the six chapters on a computer, without phone installation', () => {
    expect(ids(fakeTourContext())).toEqual([
      'tasks-overview',
      'my-tasks',
      'search',
      'filters',
      'create-open',
      'create-title',
      'create-description',
      'create-assignees',
      'create-priority',
      'create-due',
      'create-submit',
      'create-close',
      'sample-open',
      'sample-head',
      'sample-decline',
      'sample-accept',
      'sample-status',
      'sample-checklist',
      'sample-files',
      'sample-chat',
      'sample-history',
      'sample-close',
      'to-people',
      'people-search',
      'people-to-structure',
      'people-tree',
      'notification-center',
      'to-settings',
      'settings-prefs',
      'settings-digest',
      'navigation',
      'logout',
      'help',
    ])
    expect([...new Set(basicsTour.steps(fakeTourContext()).map((step) => step.chapter))]).toEqual(
      BASICS_CHAPTERS.filter((chapter) => chapter.title !== 'Установка на телефон').map((chapter) => chapter.title),
    )
  })

  it.each([
    [IPHONE, 'iPhone: нажмите «Поделиться»', ['Safari', 'квадрат со стрелкой вверх', 'Прокрутите', '«На экран «Домой»»', '«Добавить»']],
    [ANDROID, 'Установка на Android', ['меню приложения (≡)', '«Установить приложение»', 'подтвердите установку', 'значка']],
  ] as const)('ends the entire overview with illustrated installation on %s', (ua, title, instructions) => {
    installDevice(ua)
    const steps = basicsTour.steps(fakeTourContext({ phone: true }))
    const installation = steps.filter((step) => step.chapter === 'Установка на телефон')
    expect(installation.map((step) => step.id)).toEqual(ua === IPHONE ? ['install-device', 'install-home-screen'] : ['install-device'])
    expect(installation[0]).toMatchObject({ kind: 'explain', title })
    const text = installation.map((step) => step.body).join(' ')
    for (const part of instructions) expect(text).toContain(part)
    const screenshots = installation.map((step) => step.image)
    expect(screenshots.every((image) => image?.alt && image.width > 0 && image.height > 0)).toBe(true)
    expect(screenshots[0]!.src).toContain(ua === IPHONE ? 'iphone2' : 'android')
    if (ua === IPHONE) expect(screenshots[1]!.src).toContain('iphone1')
    // Only explains screenshots; does not open a system install prompt.
    expect(installation.every((step) => step.kind === 'explain')).toBe(true)
    expect(installation.every((step) => step.action === undefined)).toBe(true)
    const stepIds = steps.map((step) => step.id)
    expect(stepIds.indexOf('notification-center')).toBeLessThan(stepIds.indexOf('install-device'))
    expect(stepIds.indexOf('help')).toBeLessThan(stepIds.indexOf('install-device'))
    expect(stepIds.slice(-installation.length)).toEqual(installation.map((step) => step.id))
    expect(stepIds).toContain('to-settings') // Notifications still take the person there first.
    expect(new Set(stepIds).size).toBe(stepIds.length)
    expect(stepIds.every((id) => (BASICS_STEP_IDS as readonly string[]).includes(id))).toBe(true)
  })

  it('skips installation in the installed app and preserves the way to notification settings', () => {
    for (const [ua, standalone, iosStandalone] of [[ANDROID, true, false], [IPHONE, false, true], ['', false, false]] as const) {
      installDevice(ua, standalone, iosStandalone)
      const stepIds = ids(fakeTourContext({ phone: true }))
      expect(stepIds.some((id) => id.startsWith('install-'))).toBe(false)
      expect(stepIds).toContain('settings-menu')
      expect(stepIds).toContain('to-settings')
      // Resume saved on the phone, now on another device or after launching from its icon.
      const resume = ids(fakeTourContext({ section: 'help', phone: true }), 'install-device')
      expect(resume).toEqual(ids(fakeTourContext({ section: 'help', phone: true }), 'help'))
      expect(resume.at(-1)).toBe('help')
      expect(resume.length).toBeGreaterThan(0)
    }
  })

  it('resumes every installation step from the chapter start, including a wide phone layout', () => {
    installDevice(IPHONE)
    const chapter = BASICS_CHAPTERS.find((item) => item.title === 'Установка на телефон')!
    for (const from of chapter.ids) {
      expect(chapterTitle(from)).toBe('Установка на телефон')
      expect(ids(fakeTourContext({ section: 'help', phone: true }), from)).toEqual([
        'install-menu', 'install-menu-link', 'install-to-settings', 'install-device', 'install-home-screen',
      ])
      expect(ids(fakeTourContext({ section: 'settings', phone: true }), from)[0]).toBe('install-device')
      expect(ids(fakeTourContext({ section: 'help', phone: false }), from).slice(0, 2)).toEqual(['install-to-settings', 'install-device'])
    }
    // The old notifications progress still resumes its own chapter.
    expect(ids(fakeTourContext({ section: 'help', phone: true }), 'to-settings')[0]).toBe('notification-center')
  })

  it('starts on «Задачи» there, goes there first from elsewhere (on a phone through the menu)', () => {
    expect(ids(fakeTourContext({ section: 'help' })).slice(0, 2)).toEqual(['to-tasks', 'tasks-overview'])
    expect(ids(fakeTourContext({ section: 'help', phone: true })).slice(0, 3)).toEqual(['menu', 'to-tasks', 'tasks-overview'])
    // The later chapters find the screen where the ones before left it: the form opens on «Задачи» without a way back to them.
    expect(ids(fakeTourContext({ section: 'help', phone: true }))).not.toContain('create-to-tasks')
  })

  it('asks those on «Отделы» to open «Канбан», where the chips, the search and «Фильтры» are', () => {
    expect(ids(fakeTourContext({ tasksView: 'places', placesVisible: true })).slice(0, 3)).toEqual(['tasks-overview', 'to-board', 'my-tasks'])
    expect(basicsTour.steps(fakeTourContext({ placesVisible: true }))[0]!.body).toContain('«Отделы»')
  })

  it('goes on from the start of the chapter it was left in, the way built from where the person is now', () => {
    const fromHelp = (from: string, phone = false) => ids(fakeTourContext({ section: 'help', phone }), from)
    expect(fromHelp('sample-checklist')[0]).toBe('sample-open')
    expect(fromHelp('create-due').slice(0, 3)).toEqual(['create-to-tasks', 'create-open', 'create-title'])
    expect(fromHelp('create-due', true).slice(0, 3)).toEqual(['create-menu', 'create-to-tasks', 'create-open'])
    expect(fromHelp('people-tree', true).slice(0, 3)).toEqual(['people-menu', 'to-people', 'people-search'])
    // Left on the way into a chapter: that chapter.
    expect(fromHelp('to-settings')[0]).toBe('notification-center')
    // The steps of the overview of 02.11 a stand may have saved.
    expect(fromHelp('filters').slice(0, 2)).toEqual(['to-tasks', 'tasks-overview'])
    expect(fromHelp('notification-center')[0]).toBe('notification-center')
    expect(fromHelp('help')[0]).toBe('navigation')
    // An unknown step: from the beginning.
    expect(fromHelp('made-up')).toEqual(ids(fakeTourContext({ section: 'help' })))
    expect(chapterTitle('sample-files')).toBe('Учебная задача')
    expect(chapterTitle('made-up')).toBeNull()
  })

  it('opens and closes the form and the made-up task by «Далее», not by itself', () => {
    const steps = basicsTour.steps(fakeTourContext())
    const actions = steps.filter((step) => step.action).map((step) => [step.id, step.action])
    expect(actions).toEqual([
      ['create-close', 'close-task-form'],
      ['sample-open', 'open-sample-task'],
      ['sample-close', 'close-sample-task'],
    ])
    for (const step of steps.filter((s) => s.action)) expect(step.kind, step.id).toBe('explain')
    // «Взять в работу» of the made-up task is the person's own tap (or «Далее» taps it).
    expect(steps.find((step) => step.id === 'sample-accept')).toMatchObject({ kind: 'go', anchor: 'sample.accept' })
  })

  it('points at the menu and «Помощь» of the layout on screen; a phone closes its menu before the last step', () => {
    const anchorsOf = (phone: boolean) => basicsTour.steps(fakeTourContext({ phone })).flatMap((step) => anchorNames(step))
    expect(anchorsOf(false)).toEqual(expect.arrayContaining(['menu.main', 'menu.logout', 'nav.help']))
    const phone = basicsTour.steps(fakeTourContext({ phone: true }))
    expect(phone.slice(-4).map((step) => [step.id, step.kind, step.action])).toEqual([
      ['menu-open', 'go', undefined],
      ['navigation', 'explain', undefined],
      ['logout', 'explain', 'close-menu'],
      ['help', 'explain', undefined],
    ])
    expect(anchorNames(phone.at(-1)!)).toEqual(['nav.help-button'])
    // The card of this device, on a phone only.
    expect(ids(fakeTourContext({ phone: true }))).toContain('settings-device')
    expect(ids(fakeTourContext())).not.toContain('settings-device')
  })

  it('leaves out in the demo what it has not: the form of a new task and signing out', () => {
    vi.stubEnv('VITE_DEMO', '1')
    expect(ids(fakeTourContext()).filter((id) => id.startsWith('create-') || id === 'logout')).toEqual([])
    const phone = basicsTour.steps(fakeTourContext({ phone: true }))
    expect(phone.slice(-2).map((step) => [step.id, step.action])).toEqual([
      ['navigation', 'close-menu'],
      ['help', undefined],
    ])
  })
})
