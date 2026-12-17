import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ADMIN_RIGHT_KEYS, HELP_CATALOG, type HelpCaps } from '@task-manager/shared/model'
import { everyTourContext, fakeTourContext } from '../engine/testing'
import { anchorNames, type TourContext, type TourDefinition } from '../engine/types'
import { TOURS } from './index'
import { peopleTours } from './people'
import { OUTSIDE_TASK } from './steps'

const tour = (id: string): TourDefinition => {
  const found = peopleTours.find((item) => item.id === id)
  if (!found) throw new Error(`no tour ${id}`)
  return found
}
const ids = (id: string, ctx: TourContext) => tour(id).steps(ctx).map((step) => step.id)

const caps = (over: Partial<HelpCaps>): HelpCaps => ({ ...fakeTourContext().caps, ...over })
/** Whoever has people under them: «Пульс» in the menu, the invitation. */
const HEAD: Partial<TourContext> = { caps: caps({ hasReports: true, rights: ['invite'] }), showPulse: true, placesVisible: true }
const OWNER: Partial<TourContext> = { caps: caps({ isAdmin: true, isOwner: true, hasReports: true, rights: ADMIN_RIGHT_KEYS }), showPulse: true, showAdmin: true, placesVisible: true }

/** From «Помощь», where «Показать» is tapped: a desktop and a phone (the menu behind «≡»). */
const fromHelp = (over: Partial<TourContext> = {}) => fakeTourContext({ section: 'help', ...over })
const fromHelpOnPhone = (over: Partial<TourContext> = {}) => fakeTourContext({ section: 'help', phone: true, ...over })

const IDS = [
  'people-find',
  'people-structure',
  'people-write',
  'people-invite',
  'profile-card',
  'profile-photo',
  'profile-schedule',
  'ai-connect',
  'ai-disconnect',
  'pulse-what',
  'chats-general-group',
]
const TEXT_ONLY = ['people-manager-role', 'people-admin-actions', 'chats-files', 'chats-edit-message', 'pulse-how', 'pulse-who-sees', 'pulse-load']

describe('the tours of «Сотрудники», one’s own card, the pulse and the chats', () => {
  it('are the eleven questions with «Показать»; the text-only ones have none', () => {
    expect(peopleTours.map((item) => item.id)).toEqual(IDS)
    const questions = new Set(HELP_CATALOG.map((item) => item.id))
    for (const id of [...IDS, ...TEXT_ONLY]) expect(questions.has(id), id).toBe(true)
    for (const id of IDS) expect(TOURS[id], id).toBeDefined()
    for (const id of TEXT_ONLY) expect(TOURS[id], id).toBeUndefined()
  })

  it('run outside an open card (the page and the menu are behind it), and say so there', () => {
    const open = { openTaskId: 'T-1' }
    for (const id of IDS.filter((id) => id !== 'people-invite'))
      for (const who of [{}, HEAD, OWNER]) {
        expect(tour(id).available?.(fakeTourContext(who)), id).toBe(true)
        expect(tour(id).available?.(fakeTourContext({ ...who, ...open })), id).toBe(OUTSIDE_TASK)
      }
  })

  it('«Пригласить» is shown only to those who invite: with reports, the right, or an administrator', () => {
    const invite = tour('people-invite')
    expect(invite.available?.(fakeTourContext())).toBe(false)
    expect(invite.available?.(fakeTourContext({ openTaskId: 'T-1' }))).toBe(false)
    expect(invite.available?.(fakeTourContext({ caps: caps({ rights: ['invite'], hasReports: true }) }))).toBe(true)
    expect(invite.available?.(fakeTourContext(HEAD))).toBe(true)
    expect(invite.available?.(fakeTourContext(OWNER))).toBe(true)
    expect(invite.available?.(fakeTourContext({ caps: caps({ isAdmin: true }) }))).toBe(true)
    expect(invite.available?.(fakeTourContext({ ...HEAD, openTaskId: 'T-1' }))).toBe(OUTSIDE_TASK)
  })
})

describe('«Сотрудники»', () => {
  it('find: the way there, the search, a person — on «Список» and on «Структура» alike', () => {
    expect(ids('people-find', fromHelp())).toEqual(['to-people', 'to-colleague-search', 'search', 'person'])
    expect(ids('people-find', fromHelpOnPhone())).toEqual(['menu', 'to-people', 'to-colleague-search', 'search', 'person'])
    expect(ids('people-find', fakeTourContext({ section: 'people' }))).toEqual(['to-colleague-search', 'search', 'person'])
    const person = tour('people-find').steps(fromHelp()).find((step) => step.id === 'person')!
    expect(anchorNames(person)).toEqual(['people.person', 'people.tree-person'])
  })

  it('structure: the way there, the tab «Структура» (the person taps it, «Далее» taps it for them), the tree', () => {
    expect(ids('people-structure', fromHelp())).toEqual(['to-people', 'to-structure', 'tree'])
    expect(ids('people-structure', fromHelpOnPhone())).toEqual(['menu', 'to-people', 'to-structure', 'tree'])
    expect(ids('people-structure', fakeTourContext({ section: 'people' }))).toEqual(['to-structure', 'tree'])
    const steps = tour('people-structure').steps(fromHelp())
    expect(steps.find((step) => step.id === 'to-structure')).toMatchObject({ kind: 'go', anchor: 'nav.people-structure' })
    expect(steps.find((step) => step.id === 'to-structure')?.to).toBeUndefined()
    expect(steps.find((step) => step.id === 'tree')).toMatchObject({ kind: 'explain', anchor: 'people.tree-person' })
  })

  it('write: only the explanation — «Написать» is in the card, which the tour does not open', () => {
    expect(ids('people-write', fromHelp())).toEqual(['to-people', 'write'])
    expect(ids('people-write', fromHelpOnPhone())).toEqual(['menu', 'to-people', 'write'])
    expect(tour('people-write').steps(fromHelp()).at(-1)).toMatchObject({ kind: 'explain' })
  })

  it('invite: the button is a «переход» (the form opens in the page), the fields and «Создать …» are only explained', () => {
    expect(ids('people-invite', fromHelp(HEAD))).toEqual(['to-people', 'to-colleague-search', 'to-invite', 'invite-who', 'invite-submit'])
    expect(ids('people-invite', fromHelpOnPhone(OWNER))).toEqual(['menu', 'to-people', 'to-colleague-search', 'to-invite', 'invite-who', 'invite-submit'])
    expect(ids('people-invite', fakeTourContext({ ...HEAD, section: 'people' }))).toEqual(['to-colleague-search', 'to-invite', 'invite-who', 'invite-submit'])
    const steps = tour('people-invite').steps(fromHelp(HEAD))
    expect(steps.find((step) => step.id === 'to-invite')).toMatchObject({ kind: 'go', anchor: 'nav.people-invite' })
    for (const id of ['invite-who', 'invite-submit']) expect(steps.find((step) => step.id === id)?.kind, id).toBe('explain')
  })

  it('invite: the text follows the form — a manager is asked for only of those who hold the right to place people', () => {
    const body = (who: Partial<TourContext>) => tour('people-invite').steps(fromHelp(who)).find((step) => step.id === 'invite-who')!.body
    expect(body(HEAD)).toContain('встаёт под вас')
    expect(body(HEAD)).not.toContain('«Руководитель»')
    expect(body({ caps: caps({ hasReports: true, rights: ['invite', 'set_structure'] }) })).toContain('«Руководитель»')
    expect(body({ caps: caps({ hasReports: true, rights: ['invite', 'set_structure'] }) })).not.toContain('встаёт под вас')
    expect(body(OWNER)).toContain('«Руководитель»')
  })
})

describe('one’s own card', () => {
  it('profile-card: the way to the card, then the photo, the schedule, the contacts (ТЗ §9)', () => {
    expect(ids('profile-card', fromHelp())).toEqual(['to-me', 'to-employee-profile', 'photo', 'schedule', 'contacts'])
    expect(ids('profile-card', fromHelpOnPhone())).toEqual(['menu', 'to-me', 'to-employee-profile', 'photo', 'schedule', 'contacts'])
    const steps = tour('profile-card').steps(fromHelp())
    expect(steps.find((step) => step.id === 'to-me')).toMatchObject({ kind: 'go', anchor: 'nav.me' })
    expect(steps.slice(1).map((step) => [step.kind, ...anchorNames(step)])).toEqual([
      ['go', 'nav.employee-profile'],
      ['explain', 'profile.photo'],
      ['explain', 'profile.schedule'],
      ['explain', 'profile.contacts'],
    ])
  })

  it('the photo step says to add one, or — when there is one — that it can be changed or removed', () => {
    const body = (id: string, avatarVersion: string | null) => {
      const me = { ...fakeTourContext().me, avatarVersion }
      return tour(id).steps(fromHelp({ me })).find((step) => step.id === 'photo')!.body
    }
    expect(body('profile-card', null)).toBe('Добавьте фото, чтобы коллегам было проще узнать вас в задачах и чате.')
    expect(body('profile-card', 'v1')).toBe('Фото можно сменить или убрать в своей карточке.')
    expect(body('profile-photo', null)).toContain('«Добавить фото»')
    expect(body('profile-photo', 'v1')).toContain('«Сменить фото»')
    expect(body('profile-photo', 'v1')).toContain('«Убрать фото»')
  })

  it('profile tours reach the card and AI tours reach the connections settings', () => {
    expect(ids('profile-photo', fromHelp())).toEqual(['to-me', 'to-employee-profile', 'photo'])
    expect(ids('profile-schedule', fromHelp())).toEqual(['to-me', 'to-employee-profile', 'schedule'])
    expect(ids('ai-connect', fromHelp())).toEqual(['to-settings', 'to-ai-connections', 'ai'])
    expect(ids('ai-disconnect', fromHelp())).toEqual(['to-settings', 'to-ai-connections', 'ai'])
    expect(ids('profile-photo', fromHelpOnPhone())).toEqual(['menu', 'to-me', 'to-employee-profile', 'photo'])
    expect(ids('ai-disconnect', fromHelpOnPhone())).toEqual(['menu', 'to-settings', 'to-ai-connections', 'ai'])
    for (const id of ['ai-connect', 'ai-disconnect']) expect(anchorNames(tour(id).steps(fromHelp()).at(-1)!), id).toEqual(['profile.ai'])
    expect(anchorNames(tour('profile-schedule').steps(fromHelp()).at(-1)!)).toEqual(['profile.schedule'])
  })
})

describe('«Пульс»', () => {
  it('opens Load and Results before highlighting the table and period', () => {
    const reportSteps = ['to-pulse-load', 'pulse-table', 'to-pulse-results', 'pulse-period']
    expect(ids('pulse-what', fromHelp(HEAD))).toEqual(['to-pulse', ...reportSteps])
    expect(ids('pulse-what', fromHelpOnPhone(OWNER))).toEqual(['menu', 'to-pulse', ...reportSteps])
    expect(ids('pulse-what', fakeTourContext({ ...HEAD, section: 'pulse' }))).toEqual(reportSteps)
    const steps = tour('pulse-what').steps(fromHelp(HEAD))
    expect(steps.slice(1).map((step) => [step.kind, ...anchorNames(step)])).toEqual([
      ['go', 'nav.pulse-load'],
      ['explain', 'pulse.block'],
      ['go', 'nav.pulse-results'],
      ['explain', 'rating.period'],
    ])
  })

  it('opens Profile for an employee without the team Pulse', () => {
    expect(ids('pulse-what', fromHelp())).toEqual(['to-me', 'to-employee-profile', 'pulse-block'])
    expect(ids('pulse-what', fromHelpOnPhone())).toEqual(['menu', 'to-me', 'to-employee-profile', 'pulse-block'])
    expect(tour('pulse-what').steps(fromHelp()).at(-1)).toMatchObject({ kind: 'explain', anchor: 'pulse.block' })
  })

  it('does not unfold the block: it is only explained', () => {
    for (const who of [{}, HEAD, OWNER]) expect(tour('pulse-what').steps(fromHelp(who)).filter((step) => step.kind === 'go').map((step) => step.id)).toEqual(expect.not.arrayContaining(['pulse-block']))
  })
})

describe('«Чаты»', () => {
  const withGroups: Partial<TourContext> = { caps: caps({ rights: ['manage_groups'] }) }

  it('the general chat in the menu, then «Чаты», «Новая группа», and «Удалённые чаты» for those who manage groups', () => {
    expect(ids('chats-general-group', fromHelp())).toEqual(['general-chat', 'to-chats', 'new-group'])
    expect(ids('chats-general-group', fromHelp(withGroups))).toEqual(['general-chat', 'to-chats', 'new-group', 'deleted-chats'])
    expect(ids('chats-general-group', fromHelp(OWNER))).toEqual(['general-chat', 'to-chats', 'new-group', 'deleted-chats'])
    expect(ids('chats-general-group', fromHelp(HEAD))).toEqual(['general-chat', 'to-chats', 'new-group'])
  })

  it('on a phone the menu is opened first, and the general chat is explained in it, before «Чаты»', () => {
    expect(ids('chats-general-group', fromHelpOnPhone())).toEqual(['menu', 'general-chat', 'to-chats', 'new-group'])
    expect(ids('chats-general-group', fromHelpOnPhone(withGroups))).toEqual(['menu', 'general-chat', 'to-chats', 'new-group', 'deleted-chats'])
    const steps = tour('chats-general-group').steps(fromHelpOnPhone())
    expect(steps.find((step) => step.id === 'menu')?.kind).toBe('go')
    expect(steps.find((step) => step.id === 'to-chats')).toMatchObject({ kind: 'go', to: 'chats' })
  })

  it('already in «Чаты»: no way there; the general chat only where its menu item is on screen (a desktop)', () => {
    expect(ids('chats-general-group', fakeTourContext({ section: 'chats' }))).toEqual(['general-chat', 'new-group'])
    expect(ids('chats-general-group', fakeTourContext({ section: 'chats', phone: true }))).toEqual(['new-group'])
    expect(ids('chats-general-group', fakeTourContext({ section: 'chats', ...withGroups }))).toEqual(['general-chat', 'new-group', 'deleted-chats'])
  })

  it('never taps a chat, the general chat, «Новая группа» or «Удалённые чаты»: they are explained', () => {
    for (const ctx of [fromHelp(OWNER), fromHelpOnPhone(OWNER), fakeTourContext({ section: 'chats', ...OWNER })]) {
      const steps = tour('chats-general-group').steps(ctx)
      for (const step of steps.filter((item) => ['general-chat', 'new-group', 'deleted-chats'].includes(item.id))) expect(step.kind, step.id).toBe('explain')
    }
  })
})

describe('every step of these tours', () => {
  const steps = IDS.flatMap((id) => [...everyTourContext(), fromHelp(OWNER), fromHelpOnPhone(OWNER), fakeTourContext({ section: 'chats', ...OWNER }), fakeTourContext({ section: 'pulse', ...OWNER })].flatMap((ctx) => tour(id).steps(ctx).map((step) => ({ id, step }))))

  it('points at something on the screen (no step is plain text)', () => {
    expect(steps.length).toBeGreaterThan(100)
    for (const { id, step } of steps) expect(anchorNames(step).length, `${id}/${step.id}`).toBeGreaterThan(0)
  })

  it('taps only what only navigates: the menu, the sections, the own name, a tab, the button that opens the form', () => {
    const allowed = [
      'nav.menu', 'nav.people', 'nav.pulse', 'nav.chats', 'nav.me',
      'nav.people-structure', 'nav.people-invite', 'nav.people-list',
      'nav.settings', 'nav.settings-connections', 'nav.employee-profile', 'nav.pulse-load', 'nav.pulse-results',
    ]
    for (const { id, step } of steps.filter((item) => item.step.kind === 'go')) for (const name of anchorNames(step)) expect(allowed, `${id}/${step.id}`).toContain(name)
  })

  it('has a short text of its own, without the names of the code', () => {
    for (const { id, step } of steps) {
      expect(step.title.length, `${id}/${step.id}`).toBeGreaterThan(0)
      expect(step.body.length, `${id}/${step.id}`).toBeLessThan(320)
      expect(`${step.title} ${step.body}`, `${id}/${step.id}`).not.toMatch(/\b(API|data-help|anchor|class|nav\.|people\.|profile\.|pulse\.|chats\.)/)
    }
  })
})

// The names of buttons and fields in the texts are those on the screen: a renamed button breaks this, not the tour silently.
describe('the names in the texts', () => {
  const SRC = fileURLToPath(new URL('../..', import.meta.url))
  // Not names as they stand on the screen: the tabs «Список» and «Структура» in another case, and a button of the page the assistant
  // opens (the server's, not in this code).
  const NOT_NAMES = new Set(['Списке', 'Структуре', 'Структуру', 'Разрешить'])

  function codeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return path.endsWith(join('help', 'tours')) ? [] : codeFiles(path)
      return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
    })
  }

  it('are in the code of the app', () => {
    const code = codeFiles(SRC).map((file) => readFileSync(file, 'utf8')).join('\n')
    const names = new Set<string>()
    for (const id of IDS)
      for (const ctx of [fromHelp(OWNER), fromHelpOnPhone(OWNER), fakeTourContext({ section: 'chats', ...OWNER }), fakeTourContext({ ...HEAD, me: { ...fakeTourContext().me, avatarVersion: 'v1' } })])
        for (const step of tour(id).steps(ctx)) for (const match of `${step.title} ${step.body}`.matchAll(/«([^»]+)»/g)) names.add(match[1]!)
    expect(names.size).toBeGreaterThan(30)
    expect([...names].filter((name) => !NOT_NAMES.has(name) && !code.includes(name))).toEqual([])
  })
})
