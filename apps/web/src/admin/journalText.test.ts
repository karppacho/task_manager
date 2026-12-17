import { describe, expect, it } from 'vitest'
import { JOURNAL_ACTIONS, type JournalAction, type JournalEntryDto } from '@task-manager/shared/model'
import { JOURNAL_ACTION_LABELS, UNKNOWN_ACTION, UNKNOWN_ACTOR, actorText, basisText, describeEntry, journalWhen, targetText } from './journalText'

// The journal in words: one test for every kind of entry the contract lists, then the odd data.

const entry = (action: string, over: Partial<JournalEntryDto> = {}): JournalEntryDto => ({
  id: 1,
  at: '2026-10-30T11:05:00.000Z',
  actor: { id: 'a', name: 'Анна Белова' },
  action: action as JournalAction,
  target: { kind: 'user', id: 'u', name: 'Пётр Смирнов' },
  before: null,
  after: null,
  basis: 'право 10',
  ...over,
})

const unit = (name = 'Поддержка') => ({ kind: 'unit' as const, id: 'x', name })
const office = (name = 'Склад') => ({ kind: 'office' as const, id: 'x', name })

describe('people', () => {
  it('user_invited: who was invited and where they stand', () => {
    const text = describeEntry(
      entry('user_invited', {
        after: { login: 'smirnov', firstName: 'Пётр', lastName: 'Смирнов', managerName: 'Анна Белова', unitName: 'Поддержка', officeName: 'Склад', isAdmin: true },
        basis: 'право 1, право 2',
      }),
    )
    expect(text.what).toBe('Сотрудник приглашён')
    expect(text.target).toBe('Пётр Смирнов')
    expect(text.lines).toEqual(['Логин: smirnov', 'Руководитель: Анна Белова', 'Отдел: Поддержка', 'Офис: Склад', 'Администратор: да'])
    expect(text.basis).toBe('право «Приглашать сотрудников», право «Менять руководителя, отдел и офис»')
  })

  it('user_invited: names only what is there', () => {
    const text = describeEntry(entry('user_invited', { after: { login: 'smirnov', managerName: 'Анна Белова', unitName: null, officeName: null, isAdmin: false } }))
    expect(text.lines).toEqual(['Логин: smirnov', 'Руководитель: Анна Белова'])
  })

  it('user_updated: name, role, manager, department and office as «было → стало»', () => {
    const text = describeEntry(
      entry('user_updated', {
        before: { firstName: 'Пётр', lastName: 'Смирнов', jobTitle: 'Диспетчер', managerId: 'm1', managerName: 'Анна Белова', unitId: 'u1', unitName: 'Поддержка', officeId: null, officeName: null },
        after: { firstName: 'Петр', lastName: 'Смирнов-Иванов', jobTitle: '', managerId: 'm2', managerName: 'Олег Орлов', unitId: null, unitName: null, officeId: 'o1', officeName: 'Склад' },
        basis: 'по структуре, право 2, право 3',
      }),
    )
    expect(text.what).toBe('Карточка сотрудника изменена')
    expect(text.lines).toEqual([
      'Имя: Пётр → Петр',
      'Фамилия: Смирнов → Смирнов-Иванов',
      'Роль в компании: Диспетчер → не указана',
      'Руководитель: Анна Белова → Олег Орлов',
      'Отдел: Поддержка → нет',
      'Офис: нет → Склад',
    ])
    expect(text.basis).toBe('по структуре, право «Менять руководителя, отдел и офис», право «Менять имя и роль»')
  })

  it('user_updated: the birthday is «указан», «изменён» or «убран» — and never a date', () => {
    const line = (before: unknown, after: unknown) => describeEntry(entry('user_updated', { before: { birthDate: before }, after: { birthDate: after } })).lines
    expect(line(null, 'set')).toEqual(['День рождения указан'])
    expect(line('set', null)).toEqual(['День рождения убран'])
    expect(line('set', 'set')).toEqual(['День рождения изменён'])
    // Even if a date got into an entry (an old server), the text does not repeat it.
    const leaked = line('1990-05-01', '1991-06-02')
    expect(leaked).toEqual(['День рождения изменён'])
    expect(JSON.stringify(describeEntry(entry('user_updated', { before: { birthDate: '1990-05-01' }, after: { birthDate: null } })))).not.toContain('1990')
  })

  it('user_updated: the work schedule in the words of the card', () => {
    const schedule = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', format: 'office' }
    expect(describeEntry(entry('user_updated', { before: { workSchedule: null }, after: { workSchedule: schedule } })).lines).toEqual([
      'График: не указан → пн–пт 09:00–18:00 · офис',
    ])
    expect(describeEntry(entry('user_updated', { before: { workSchedule: schedule }, after: { workSchedule: null } })).lines).toEqual([
      'График: пн–пт 09:00–18:00 · офис → не указан',
    ])
    // Not a schedule at all: still a line, not a failure.
    expect(describeEntry(entry('user_updated', { before: { workSchedule: null }, after: { workSchedule: { days: 'all' } } })).lines).toEqual(['График: не указан → изменён'])
  })

  it('user_updated: the list position of an older entry (no names kept) is only said to be changed', () => {
    expect(describeEntry(entry('user_updated', { before: { positionId: 'p1' }, after: { positionId: null } })).lines).toEqual(['Должность из списка изменена'])
  })

  it('user_updated: an entry with ids but no names still says what changed', () => {
    const text = describeEntry(entry('user_updated', { before: { unitId: 'a', officeId: 'b' }, after: { unitId: 'c', officeId: null }, basis: 'собственник' }))
    expect(text.lines).toEqual(['Отдел: изменён', 'Офис: изменён'])
  })

  it('user_blocked, user_unblocked, invite_reissued: just the fact', () => {
    expect(describeEntry(entry('user_blocked'))).toMatchObject({ what: 'Учётка отключена', target: 'Пётр Смирнов', lines: [], list: [] })
    expect(describeEntry(entry('user_unblocked'))).toMatchObject({ what: 'Учётка возвращена', lines: [] })
    expect(describeEntry(entry('invite_reissued', { basis: 'право 10' }))).toMatchObject({ what: 'Вход сброшен, выдана новая ссылка-приглашение', lines: [], basis: 'право «Раздавать права»' })
  })

  it('password_link_issued, password_changed_by_link: the link given, and the password changed by it, each its own fact', () => {
    expect(describeEntry(entry('password_link_issued', { basis: 'администратор' }))).toMatchObject({
      what: 'Выдана ссылка для нового пароля',
      target: 'Пётр Смирнов',
      lines: [],
      list: [],
      basis: 'администратор',
    })
    // The one acting is the person themself (actorText), and the basis says how: by the link.
    const changed = entry('password_changed_by_link', { actor: { id: 'u', name: 'Пётр Смирнов' }, basis: 'по ссылке' })
    expect(describeEntry(changed)).toMatchObject({ what: 'Пароль изменён по ссылке', target: 'Пётр Смирнов', lines: [], basis: 'по ссылке' })
    expect(actorText(changed)).toBe('Пётр Смирнов')
  })
})

describe('rights', () => {
  it('rights_changed: each right by its name, without a number, «да / нет / как у отдела»', () => {
    const text = describeEntry(
      entry('rights_changed', {
        before: { rights: { edit_profile: true, block: false } },
        after: { rights: { edit_profile: false, set_hot: true } },
      }),
    )
    expect(text.what).toBe('Права сотрудника изменены')
    expect(text.lines).toEqual([
      '«Менять имя и роль»: да → нет',
      '«Блокировать и возвращать учётки»: нет → как у отдела',
      '«Ставить «Горит» на любые видимые задачи»: как у отдела → да',
    ])
  })

  it('rights_changed: leaves out a right the screen does not know', () => {
    const text = describeEntry(entry('rights_changed', { before: { rights: {} }, after: { rights: { invite: true, teleport: true, block: 'yes' } } }))
    expect(text.lines).toEqual(['«Приглашать сотрудников»: как у отдела → да'])
  })

  it('admin_changed: switched on — and which personal settings it cleared', () => {
    const text = describeEntry(
      entry('admin_changed', { before: { isAdmin: false, rights: { invite: true, block: false } }, after: { isAdmin: true }, basis: 'собственник' }),
    )
    expect(text.what).toBe('Сотрудник сделан администратором')
    expect(text.lines).toEqual([
      'Снята личная настройка: «Приглашать сотрудников» (было: да)',
      'Снята личная настройка: «Блокировать и возвращать учётки» (было: нет)',
    ])
    expect(text.basis).toBe('собственник')
  })

  it('admin_changed: switched on with nothing to clear, switched off', () => {
    expect(describeEntry(entry('admin_changed', { before: { isAdmin: false }, after: { isAdmin: true } }))).toMatchObject({ what: 'Сотрудник сделан администратором', lines: [] })
    expect(describeEntry(entry('admin_changed', { before: { isAdmin: true }, after: { isAdmin: false } }))).toMatchObject({
      what: 'С сотрудника сняты права администратора',
      lines: [],
    })
    expect(describeEntry(entry('admin_changed'))).toMatchObject({ what: 'Администратор назначен или снят', lines: [] })
  })

  it('unit_rights_changed: what was given and what was taken away', () => {
    const text = describeEntry(
      entry('unit_rights_changed', { target: unit('HR'), before: { rights: ['invite', 'block'] }, after: { rights: ['invite', 'set_structure', 'edit_profile'] } }),
    )
    expect(text.what).toBe('Права отдела изменены')
    expect(text.target).toBe('Отдел «HR»')
    expect(text.lines).toEqual(['Выданы: «Менять руководителя, отдел и офис», «Менять имя и роль»', 'Сняты: «Блокировать и возвращать учётки»'])
  })

  it('unit_rights_changed: drops what is not a right', () => {
    const text = describeEntry(entry('unit_rights_changed', { target: unit(), before: { rights: 'invite' }, after: { rights: ['invite', 'fly', 7] } }))
    expect(text.lines).toEqual(['Выданы: «Приглашать сотрудников»'])
  })
})

describe('departments and offices', () => {
  it('unit_created and office_created: the name', () => {
    expect(describeEntry(entry('unit_created', { target: unit('Поддержка'), after: { name: 'Поддержка' } }))).toMatchObject({
      what: 'Отдел создан',
      target: 'Отдел «Поддержка»',
      lines: ['Название: «Поддержка»'],
    })
    expect(describeEntry(entry('office_created', { target: office('Склад'), after: { name: 'Склад' }, basis: 'собственник' }))).toMatchObject({
      what: 'Офис создан',
      target: 'Офис «Склад»',
      lines: ['Название: «Склад»'],
      basis: 'собственник',
    })
  })

  it('unit_renamed and office_renamed: from the old name to the new', () => {
    expect(describeEntry(entry('unit_renamed', { target: unit('Служба поддержки'), before: { name: 'Поддержка' }, after: { name: 'Служба поддержки' } }))).toMatchObject({
      what: 'Отдел переименован',
      lines: ['Название: «Поддержка» → «Служба поддержки»'],
    })
    expect(describeEntry(entry('office_renamed', { target: office('Склад №2'), before: { name: 'Склад' }, after: { name: 'Склад №2' } })).lines).toEqual([
      'Название: «Склад» → «Склад №2»',
    ])
  })

  it('unit_deleted and office_deleted: how many people were left without it', () => {
    const deleted = (action: 'unit_deleted' | 'office_deleted', after: Record<string, unknown>) => describeEntry(entry(action, { target: action === 'unit_deleted' ? unit() : office(), after }))
    expect(deleted('unit_deleted', { people: 5 })).toMatchObject({ what: 'Отдел удалён', lines: ['Без отдела остались 5 человек'] })
    expect(deleted('unit_deleted', { people: 1 }).lines).toEqual(['Без отдела остался 1 человек'])
    expect(deleted('unit_deleted', { people: 3 }).lines).toEqual(['Без отдела остались 3 человека'])
    expect(deleted('office_deleted', { people: 12 })).toMatchObject({ what: 'Офис удалён', lines: ['Без офиса остались 12 человек'] })
    expect(deleted('office_deleted', { people: 0 }).lines).toEqual(['В нём никого не было'])
    expect(deleted('office_deleted', { people: 2, disabledPeople: 4 }).lines).toEqual(['Без офиса остались 2 человека', 'Отключённых, у кого пропала привязка: 4'])
  })

  it('offices_filled: the result of the pass and who got which office', () => {
    const text = describeEntry(
      entry('offices_filled', {
        target: { kind: 'system', id: null, name: 'Офисы' },
        after: {
          filled: 2,
          skippedNoManagerOffice: 1,
          alreadySet: 5,
          people: [
            { name: 'Пётр Смирнов', officeName: 'Склад' },
            { name: 'Олег Орлов', officeName: 'Офис А' },
          ],
        },
        basis: 'право 6',
      }),
    )
    expect(text.what).toBe('Пустые офисы заполнены по руководителям')
    expect(text.target).toBe('Офисы')
    expect(text.lines).toEqual(['Заполнено 2; пропущено, у руководителя нет офиса, — 1; уже было — 5'])
    expect(text.list).toEqual(['Пётр Смирнов — Склад', 'Олег Орлов — Офис А'])
  })

  it('offices_filled: without the list (an older entry)', () => {
    const text = describeEntry(entry('offices_filled', { target: { kind: 'system', id: null, name: 'Офисы' }, after: { filled: 1, skippedNoManagerOffice: 0, alreadySet: 0 } }))
    expect(text.list).toEqual([])
    expect(text.lines).toEqual(['Заполнено 1; пропущено, у руководителя нет офиса, — 0; уже было — 0'])
  })
})

describe('groups', () => {
  it('group_deleted and group_restored: the group by its title', () => {
    const chat = { kind: 'chat' as const, id: 'c', name: 'Диспетчеры' }
    expect(describeEntry(entry('group_deleted', { target: chat, before: { title: 'Диспетчеры' }, basis: 'право 8' }))).toMatchObject({
      what: 'Группа удалена',
      target: 'Группа «Диспетчеры»',
      lines: [],
      basis: 'право «Управлять чужими группами»',
    })
    expect(describeEntry(entry('group_restored', { target: chat }))).toMatchObject({ what: 'Группа восстановлена', target: 'Группа «Диспетчеры»' })
  })
})

describe('every kind of the contract has its own text', () => {
  it.each(JOURNAL_ACTIONS)('%s', (action) => {
    const text = describeEntry(entry(action))
    expect(text.what).not.toContain(UNKNOWN_ACTION)
    expect(text.what).toBe(action === 'admin_changed' ? JOURNAL_ACTION_LABELS.admin_changed : JOURNAL_ACTION_LABELS[action])
    expect(text.basis).toBe('право «Раздавать права»')
  })

  it('has a label for exactly the listed kinds', () => {
    expect(Object.keys(JOURNAL_ACTION_LABELS).sort()).toEqual([...JOURNAL_ACTIONS].sort())
  })
})

describe('an unknown kind and odd data', () => {
  it('an unknown kind gets a general text and its plain facts', () => {
    const text = describeEntry(entry('teleport_user', { before: { floor: 3, city: 'Тверь', nested: { a: 1 } }, after: { floor: 5, city: 'Тверь', nested: { a: 2 } } }))
    expect(text.what).toBe(`${UNKNOWN_ACTION} (teleport_user)`)
    expect(text.target).toBe('Пётр Смирнов')
    expect(text.lines).toEqual(['floor: 3 → 5', 'city: Тверь → Тверь'])
    expect(text.basis).toBe('право «Раздавать права»')
  })

  it('does not fail on entries without before and after, or with the wrong shapes', () => {
    for (const action of [...JOURNAL_ACTIONS, 'something_else']) {
      for (const shape of [null, 'text', 5, [1, 2], {}, { rights: 'all', people: 'many', name: 7 }]) {
        expect(() => describeEntry(entry(action, { before: shape as never, after: shape as never }))).not.toThrow()
      }
    }
  })

  it('does not fail on a missing actor or target', () => {
    const odd = entry('user_blocked', { actor: undefined as never, target: undefined as never, basis: undefined as never })
    expect(() => describeEntry(odd)).not.toThrow()
    expect(describeEntry(odd)).toMatchObject({ target: '', basis: '' })
    expect(actorText(odd)).toBe(UNKNOWN_ACTOR)
  })
})

describe('basisText', () => {
  it('names the rights the server wrote by number, and leaves the rest as written', () => {
    expect(basisText('право 7')).toBe('право «Видеть пульс всех»')
    expect(basisText('по структуре, право 2')).toBe('по структуре, право «Менять руководителя, отдел и офис»')
    for (const word of ['по структуре', 'собственник', 'администратор', '']) expect(basisText(word)).toBe(word)
    // A number this screen does not know (a newer server) stays as it is.
    expect(basisText('право 12')).toBe('право 12')
  })
})

describe('who and over whom', () => {
  it('names the one acting, or says it is unknown', () => {
    expect(actorText(entry('user_blocked'))).toBe('Анна Белова')
    expect(actorText(entry('user_blocked', { actor: { id: null, name: '' } }))).toBe(UNKNOWN_ACTOR)
    expect(actorText(entry('user_blocked', { actor: { id: null, name: '   ' } }))).toBe(UNKNOWN_ACTOR)
  })

  it('names the target by its kind', () => {
    expect(targetText({ kind: 'user', id: 'u', name: 'Пётр Смирнов' })).toBe('Пётр Смирнов')
    expect(targetText({ kind: 'unit', id: 'u', name: 'Поддержка' })).toBe('Отдел «Поддержка»')
    expect(targetText({ kind: 'office', id: 'o', name: 'Склад' })).toBe('Офис «Склад»')
    expect(targetText({ kind: 'chat', id: 'c', name: 'Диспетчеры' })).toBe('Группа «Диспетчеры»')
    expect(targetText({ kind: 'system', id: null, name: 'Офисы' })).toBe('Офисы')
  })

  it('has words for a target without a name', () => {
    expect(targetText({ kind: 'user', id: 'u', name: '' })).toBe('Сотрудник')
    expect(targetText({ kind: 'unit', id: 'u', name: '' })).toBe('Отдел')
    expect(targetText({ kind: 'office', id: 'o', name: '' })).toBe('Офис')
    expect(targetText({ kind: 'chat', id: 'c', name: '' })).toBe('Группа без названия')
    expect(targetText({ kind: 'system', id: null, name: '' })).toBe('')
  })
})

describe('journalWhen', () => {
  const NOW = new Date('2026-10-30T12:00:00Z')

  it('writes the time in Moscow, whatever the machine’s zone is', () => {
    expect(journalWhen('2026-10-30T11:05:00.000Z', NOW)).toBe('30 октября, 14:05')
    expect(journalWhen('2026-03-01T00:30:00.000Z', NOW)).toBe('1 марта, 03:30')
  })

  it('moves to the next Moscow day after 21:00 UTC', () => {
    expect(journalWhen('2026-10-29T21:30:00.000Z', NOW)).toBe('30 октября, 00:30')
  })

  it('adds the year for an entry of another year', () => {
    expect(journalWhen('2025-06-01T09:00:00.000Z', NOW)).toBe('1 июня 2025, 12:00')
    // 31 December in UTC is already 1 January in Moscow: the Moscow year counts.
    expect(journalWhen('2025-12-31T21:30:00.000Z', NOW)).toBe('1 января, 00:30')
  })

  it('shows a time it cannot read as it came', () => {
    expect(journalWhen('вчера', NOW)).toBe('вчера')
  })
})
