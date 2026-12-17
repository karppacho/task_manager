import { describe, expect, it } from 'vitest'
import {
  HELP_CATALOG,
  HELP_QUICK_IDS,
  HELP_TOPIC_IDS,
  HELP_TOPICS,
  helpCaps,
  searchQuestions,
  visibleQuestions,
  type HelpCaps,
} from './help'
import { buildOrg, type OrgPerson } from './org'
import { LOAD_BUSY_MAX, LOAD_FREE_MAX, LOAD_LEVEL_LABELS } from './pulse'
import { RATING_PRINCIPLES, RATING_RULES } from './rating'

const person =(id: string, role: 'owner' | 'member', managerId: string | null, disabled = false): OrgPerson => ({ id, role, managerId, disabled })

describe('help catalog', () => {
  it('gives every question a known topic, a text and a unique id', () => {
    const ids = new Set<string>()
    for (const item of HELP_CATALOG) {
      expect(HELP_TOPIC_IDS).toContain(item.topic)
      expect(item.question.trim()).not.toBe('')
      expect(item.answer.trim()).not.toBe('')
      expect(ids.has(item.id)).toBe(false)
      ids.add(item.id)
    }
  })

  it('has a question in every topic', () => {
    for (const topic of HELP_TOPIC_IDS) {
      expect(HELP_CATALOG.some((item) => item.topic === topic)).toBe(true)
    }
    expect(Object.keys(HELP_TOPICS).sort()).toEqual([...HELP_TOPIC_IDS].sort())
  })

  it('holds the three quick questions', () => {
    for (const id of HELP_QUICK_IDS) expect(HELP_CATALOG.some((item) => item.id === id)).toBe(true)
  })

  it('keeps the old names out of the texts', () => {
    const text = HELP_CATALOG.map((item) => `${item.question} ${item.answer}`).join('\n')
    expect(text).not.toContain('Ждёт ответа')
    expect(text).not.toContain('меню → «Уведомления»')
    // The rules of the rating and the pulse live in the answers now: no window of rules, no captions under the numbers.
    expect(text).not.toContain('значок «i»')
    expect(text).not.toContain('Под каждым числом')
  })

  it('distinguishes company divisions, functional departments and independent task context', () => {
    const structure = HELP_CATALOG.find(item => item.id === 'company-divisions')!
    for (const part of ['Проект Альфа', 'Маркетинг', 'Офис', 'будущие направления', 'не выдаёт доступ']) expect(structure.answer).toContain(part)
    expect(searchQuestions(HELP_CATALOG, 'подразделение').map(item => item.id)).toContain('company-divisions')
    expect(searchQuestions(HELP_CATALOG, 'руководит несколькими').map(item => item.id)).toContain('company-heads')
    expect(HELP_CATALOG.find(item => item.id === 'task-division')?.answer).toContain('При переназначении бренд задачи сохраняется')
  })
})

describe('completed tasks in help', () => {
  const answer = (id: string) => HELP_CATALOG.find((item) => item.id === id)?.answer ?? ''

  it('explains how completed tasks appear in both views and how to find older tasks', () => {
    const text = answer('tasks-done-archive')
    for (const part of ['«Фильтры»', '«Показывать завершённые»', '«Применить»', 'группа «Завершённые»', 'за всё время с учётом фильтров', 'поиск', '«Закрыта»', 'ссылку на задачу']) {
      expect(text, part).toContain(part)
    }
    expect(text).toContain('появится колонка «Завершена»')
    expect(text).toContain('«Статус» «Завершена»')
    expect(text).not.toMatch(/30 дней|Показать ещё|50 задач/)
    expect(searchQuestions(HELP_CATALOG, 'дата закрытия').map((item) => item.id)).toContain('tasks-done-archive')
  })

  it('says the same where the answers touch the finished tasks: the views, the search, the filters, the employee page, the roadmap', () => {
    expect(answer('tasks-board-vs-list')).toContain('«Ожидает принятия», «В работе» и «На проверке»')
    expect(answer('tasks-board-vs-list')).toContain('появится колонка «Завершена»')
    expect(answer('tasks-board-vs-list')).toContain('группа «Завершённые»')
    expect(answer('tasks-board-vs-list')).toContain('за всё время с учётом фильтров')
    expect(answer('tasks-board-vs-list')).not.toMatch(/30 дней|Показать ещё/)
    expect(answer('tasks-search')).toContain('«Поиск задач»')
    expect(answer('tasks-search')).toContain('за всё время')
    expect(answer('tasks-filters')).toContain('отбирает задачи по дате закрытия')
    expect(answer('tasks-places')).toContain('«Завершённые» (закрытые за 30 дней)')
    expect(answer('roadmap-what')).toContain('завершённые за последние 30 дней')
  })
})

describe('the rules of the rating and the pulse', () => {
  const answerLines = (id: string) => HELP_CATALOG.find((item) => item.id === id)?.answer.split('\n') ?? []

  it('has both answers, for everybody, in the topic of their section', () => {
    expect(HELP_CATALOG.find((item) => item.id === 'rating-how')).toMatchObject({ topic: 'rating', audience: 'all' })
    expect(HELP_CATALOG.find((item) => item.id === 'pulse-how')).toMatchObject({ topic: 'pulse', audience: 'all' })
  })

  it('tells every principle and every rule of the rating with its points', () => {
    const lines = answerLines('rating-how')
    for (const principle of RATING_PRINCIPLES) expect(lines).toContain(principle)
    for (const rule of RATING_RULES) expect(lines).toContain(`${rule.event}: ${rule.points}`)
  })

  it('explains every figure of the pulse and the scale of the load', () => {
    const text = answerLines('pulse-how').join('\n')
    for (const figure of ['Загрузка', 'В работе', 'Не взяты в работу', 'Среднее время выполнения', 'Ждут принятия', 'Просрочено', 'Выполнено', 'В срок', 'До завершения', 'Реакция', 'Возвраты', 'Переносы']) {
      expect(text).toContain(`«${figure}»`)
    }
    expect(text).toContain('Восемь недель')
    expect(text).toContain(`до ${LOAD_FREE_MAX} — «${LOAD_LEVEL_LABELS.free}»`)
    expect(text).toContain(`больше ${LOAD_BUSY_MAX} — «${LOAD_LEVEL_LABELS.overloaded}»`)
  })

  it('explains the three reports and the personal profile route', () => {
    const text = answerLines('pulse-what').join('\n')
    for (const label of ['Профиль', 'Нагрузка', 'Результаты', 'Рейтинг', 'Как считаем']) expect(text).toContain(`«${label}»`)
  })
})

describe('the forgotten password and «Новый пароль» (03.11)', () => {
  const item = (id: string) => HELP_CATALOG.find((entry) => entry.id === id)!

  it('tells the person who forgot the password to ask for «Новый пароль», and for the reset only when the phone is gone', () => {
    const { answer, audience, topic } = item('start-forgot-password')
    expect({ audience, topic }).toEqual({ audience: 'all', topic: 'settings' })
    for (const phrase of ['«Новый пароль»', '72 часа', 'пяти неверных кодов', 'резервный код', 'Telegram и нейросети останутся', 'сбросить вам вход']) {
      expect(answer, phrase).toContain(phrase)
    }
    // The old advice, a new invitation for a forgotten password alone, is gone from the first lines.
    expect(answer.split('\n')[1]).not.toContain('ссылку-приглашение')
  })

  it('tells an administrator how the two buttons differ: the password with the code from the app, the reset for a lost phone', () => {
    const entry = item('people-admin-actions')
    expect(entry.audience).toBe('admin')
    const lines = entry.answer.split('\n')
    const password = lines.find((line) => line.startsWith('«Новый пароль»'))
    const reset = lines.find((line) => line.startsWith('«Сбросить вход»'))
    expect(password).toContain('телефон с кодом из приложения у него есть')
    expect(password).toContain('72 часа')
    expect(password).toContain('Выдаёт только администратор')
    expect(reset).toContain('потерял телефон')
    expect(reset).toContain('Только администратор')
  })

  it('is found by what a person would type: a new password, a forgotten one', () => {
    for (const query of ['новый пароль', 'забыл пароль']) {
      const found = searchQuestions(HELP_CATALOG, query).map((entry) => entry.id)
      expect(found, query).toContain('start-forgot-password')
      expect(found, query).toContain('people-admin-actions')
    }
  })
})

describe('search', () => {
  it('ignores case and ё/е', () => {
    const lower = searchQuestions(HELP_CATALOG, 'пятерка недели').map((item) => item.id)
    expect(lower).toContain('rating-top5-poll')
    expect(searchQuestions(HELP_CATALOG, 'ПЯТЁРКА Недели').map((item) => item.id)).toEqual(lower)
  })

  it('needs every word, looks in keywords, and an empty query keeps everything', () => {
    expect(searchQuestions(HELP_CATALOG, 'горящая задача').map((item) => item.id)).toContain('create-hot')
    expect(searchQuestions(HELP_CATALOG, 'горящая абракадабра')).toEqual([])
    expect(searchQuestions(HELP_CATALOG, '  ')).toHaveLength(HELP_CATALOG.length)
  })
})

describe('who sees which question', () => {
  const org = buildOrg([
    person('boss', 'owner', null),
    person('head', 'member', 'boss'),
    person('worker', 'member', 'head'),
    person('gone', 'member', 'worker', true),
  ])
  const ids = (caps: HelpCaps) => visibleQuestions(HELP_CATALOG, caps).map((item) => item.id)

  it('hides the invitation from an employee without reports', () => {
    const caps = helpCaps({ id: 'worker', role: 'member', isAdmin: false }, org)
    expect(caps.hasReports).toBe(false) // the only report is disabled
    expect(ids(caps)).not.toContain('people-invite')
    expect(ids(caps)).not.toContain('people-admin-actions')
    expect(ids(caps)).toContain('create-task')
  })

  it('shows it to a head with active reports and to admins; admin actions only to admins', () => {
    const head = helpCaps({ id: 'head', role: 'member', isAdmin: false }, org)
    expect(ids(head)).toContain('people-invite')
    expect(ids(head)).not.toContain('people-admin-actions')
    const admin = helpCaps({ id: 'worker', role: 'member', isAdmin: true }, org)
    expect(ids(admin)).toContain('people-invite')
    expect(ids(admin)).toContain('people-admin-actions')
  })

  it('counts the owner as an administrator', () => {
    expect(helpCaps({ id: 'boss', role: 'owner', isAdmin: false }, org)).toMatchObject({ isOwner: true, isAdmin: true, hasReports: true })
  })

  it('shows a question of an admin tab only to holders of its right', () => {
    const blocker = ids(helpCaps({ id: 'worker', role: 'member', isAdmin: false, rights: ['block'] }, org))
    expect(blocker).toContain('admin-what')
    expect(blocker).toContain('admin-disabled')
    expect(blocker).not.toContain('admin-rights')
    expect(blocker).not.toContain('admin-journal')
    const granter = ids(helpCaps({ id: 'worker', role: 'member', isAdmin: false, rights: ['grant_rights'] }, org))
    expect(granter).toContain('admin-rights')
    expect(granter).toContain('admin-journal')
    expect(granter).not.toContain('admin-places')
    const admin = ids(helpCaps({ id: 'worker', role: 'member', isAdmin: true }, org))
    for (const id of ['admin-rights', 'admin-places', 'admin-disabled', 'admin-groups', 'admin-journal']) expect(admin).toContain(id)
    expect(ids(helpCaps({ id: 'worker', role: 'member', isAdmin: false }, org))).not.toContain('admin-places')
  })

  it('shows the question about the overview only while the server has the tours on', () => {
    const worker = { id: 'worker', role: 'member', isAdmin: false } as const
    expect(ids(helpCaps(worker, org))).not.toContain('start-overview')
    expect(ids(helpCaps(worker, org, { tours: true }))).toContain('start-overview')
    // The others do not depend on it.
    expect(ids(helpCaps(worker, org))).toContain('work-overview')
    expect(ids(helpCaps(worker, org))).toContain('profile-card')
  })
})
