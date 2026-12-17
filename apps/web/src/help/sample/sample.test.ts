import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWorkday } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { shiftIsoDate } from '../../dates'
import {
  SAMPLE_AUTHOR,
  SAMPLE_CHECKLIST,
  SAMPLE_DESCRIPTION,
  SAMPLE_FILE,
  SAMPLE_TITLE,
  formatClock,
  formatMoment,
  sampleCreatedAt,
  sampleDueDate,
  sampleDueLabel,
  sampleHistory,
  sampleMessages,
} from './sampleData'

const DIR = fileURLToPath(new URL('.', import.meta.url))
const FILES = readdirSync(DIR)
  .filter((name) => /\.(tsx?|css)$/.test(name) && !name.includes('.test.'))
  .map((name) => ({ name, code: readFileSync(join(DIR, name), 'utf8') }))
const code = (name: string) => FILES.find((file) => file.name === name)!.code
const at = (iso: string) => new Date(iso)
const SCRIPTS = FILES.filter((file) => /\.tsx?$/.test(file.name))
const CARD = code('SampleTask.tsx')

describe('the made-up task sends nothing', () => {
  it('has its files where the tests look', () => {
    expect(FILES.map((file) => file.name).sort()).toEqual(['SampleTask.tsx', 'sample.css', 'sampleData.ts'])
  })

  it('imports no API and makes no request', () => {
    for (const { name, code } of SCRIPTS) {
      // `from '../../api'`, `from '../../api/server'`, `import('../api/http')`.
      expect(code, name).not.toMatch(/(?:from|import)\s*\(?\s*'[^']*\/api(?:\/[^']*)?'/)
      expect(code, name).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource/)
    }
  })

  it('does not take the parts of the real card that talk to the server or open people', () => {
    // TaskSummary (editors, PersonLink), LiveTask, the chat, the files block.
    for (const { name, code } of SCRIPTS) {
      expect(code, name).not.toMatch(/^import .*from '[^']*(?:InlineFields|LiveTask|PersonLink|\/chat|\/attachments|\/people)(?:\/[^']*)?'/m)
      expect(code, name).not.toMatch(/\b(?:useLive|useDraft|serverApi|api\.)/)
    }
  })

  it('loads nothing from the network by its styles', () => {
    expect(code('sample.css')).not.toMatch(/url\(|@import/)
  })
})

describe('nothing in it takes the focus or opens a window of the system', () => {
  it('has no field, no file chooser, no link', () => {
    expect(CARD).not.toMatch(/<textarea|<select|<form|contentEditable|contenteditable|type="file"|type="text"|autoFocus|\.focus\(/)
    expect(CARD).not.toMatch(/<a\b|href=|download=/)
    expect(CARD).not.toMatch(/\b(?:alert|confirm|prompt)\(|window\.open|\.print\(/)
  })

  it('has only the ticks of the checklist as inputs, and they are not for ticking', () => {
    const inputs = CARD.match(/<input\b[^>]*\/>/g) ?? []
    expect(inputs.length).toBeGreaterThan(0)
    for (const input of inputs) {
      expect(input).toContain('type="checkbox"')
      expect(input).toContain('disabled')
    }
    expect(CARD.match(/<input\b/g)).toHaveLength(inputs.length)
  })

  it('reacts to «Взять в работу» and ✕ (and a tap beside the card) only', () => {
    // dialog (beside the card), the cross, «Взять в работу»; every other button only shows.
    expect(CARD.match(/\bonClick=/g)).toHaveLength(3)
    expect(CARD).not.toMatch(/\bon(?:Change|Input|Submit|KeyDown|KeyUp|Focus|Blur|PointerDown|MouseDown|TouchStart)=/)
  })

  it('keeps the window of the real card: a modal dialog, a place for the tour to draw; Back is the tour’s, the card has no layer', () => {
    expect(CARD).toContain('<dialog')
    expect(CARD).toContain('showModal()')
    expect(CARD).not.toContain('useLayer(')
    expect(CARD).toContain('useOverlayRoot(dialog)')
    expect(CARD).toMatch(/onCancel=\{/)
    expect(CARD).toContain('closeTopLayer()')
  })
})

describe('the anchors of the overview', () => {
  it('has the nine, each once, on a block of its own', () => {
    const found = [...CARD.matchAll(/data-help="(sample\.[a-z-]+)"/g)].map((match) => match[1])
    expect([...found].sort()).toEqual([
      'sample.accept',
      'sample.chat',
      'sample.checklist',
      'sample.decline',
      'sample.due',
      'sample.files',
      'sample.head',
      'sample.history',
      'sample.status',
    ])
  })

  it('has «Взять в работу» and «Отказаться» inside the status block, and «Завершить» after them', () => {
    const status = CARD.slice(CARD.indexOf('data-help="sample.status"'), CARD.indexOf('data-help="sample.checklist"'))
    for (const anchor of ['sample.accept', 'sample.decline']) expect(status).toContain(`data-help="${anchor}"`)
    expect(status).toContain('Взять в работу')
    expect(status).toContain('Отказаться')
    // After the tap: both buttons that remain are disabled.
    expect(status).toMatch(/<button type="button" className="chip chip-accent" disabled>\s*Завершить/)
    expect(status).toMatch(/<button type="button" className="chip" disabled>\s*Попросить перенос срока/)
  })
})

describe('its styles', () => {
  it('start with `.sample-`, as the real card has its classes in the stylesheets of its own', () => {
    const css = code('sample.css').replace(/\/\*[\s\S]*?\*\//g, '')
    const selectors = [...css.matchAll(/([^{}]+)\{/g)]
      .map((match) => match[1]!.trim())
      .filter((rule) => !rule.startsWith('@'))
      .flatMap((rule) => rule.split(',').map((selector) => selector.trim()))
    expect(selectors.length).toBeGreaterThan(0)
    for (const selector of selectors) expect(selector).toMatch(/^\.sample-/)
  })
})

describe('the deadline', () => {
  it('is the second working day after today', () => {
    expect(sampleDueDate('2026-10-30')).toBe('2026-11-03') // a Friday: over the weekend to a Tuesday
    expect(sampleDueDate('2026-10-28')).toBe('2026-10-30') // an ordinary Wednesday: Friday
    expect(sampleDueDate('2026-11-07')).toBe('2026-11-10') // a Saturday: Monday is the first, Tuesday the second
  })

  it('does not count a holiday (4 November 2026 is a day off)', () => {
    expect(sampleDueDate('2026-11-02')).toBe('2026-11-05') // Monday: Tuesday, then past Wednesday the 4th to Thursday
    expect(sampleDueDate('2026-11-03')).toBe('2026-11-06') // Tuesday: past the holiday to Thursday and Friday
    expect(sampleDueDate('2026-11-04')).toBe('2026-11-06') // today itself is the holiday
  })

  it('is written as a day, the way the card writes a deadline, counted from today in Moscow', () => {
    expect(sampleDueLabel(at('2026-11-03T10:00:00Z'))).toBe('6 ноя')
    expect(sampleDueLabel(at('2026-10-30T10:00:00Z'))).toBe('3 ноя')
    // 00:30 on the 3rd in Moscow is still the 2nd in UTC: the day is the Moscow one (Tuesday, not Monday).
    expect(sampleDueLabel(at('2026-11-02T21:30:00Z'))).toBe('6 ноя')
  })

  it('is always a working day with exactly two working days between, for every day of two years', () => {
    let today = '2026-01-01'
    for (let day = 0; day < 730; day += 1, today = shiftIsoDate(today, 1)) {
      const due = sampleDueDate(today)
      expect(isWorkday(due), `${today} -> ${due}`).toBe(true)
      let workdays = 0
      for (let date = shiftIsoDate(today, 1); date <= due; date = shiftIsoDate(date, 1)) if (isWorkday(date)) workdays += 1
      expect(workdays, `${today} -> ${due}`).toBe(2)
    }
  })
})

describe('the card of the task', () => {
  it('says what the plan says', () => {
    expect(SAMPLE_TITLE).toBe('Учебная задача: познакомиться с карточкой')
    expect(SAMPLE_DESCRIPTION).toBe('Это ненастоящая задача: она есть только в обзоре и исчезнет, когда он закончится. Здесь работает только «Взять в работу», и ничего не сохраняется.')
    expect(SAMPLE_AUTHOR).toBe('Наставник')
  })

  it('has a checklist of three, the first one done', () => {
    expect(SAMPLE_CHECKLIST.map((item) => item.done)).toEqual([true, false, false])
  })

  it('has one file, not a link', () => {
    expect(SAMPLE_FILE).toMatchObject({ name: expect.stringMatching(/\.pdf$/), size: expect.stringMatching(/КБ$/), badge: 'PDF' })
    expect(CARD).not.toMatch(/\b(?:url|href|src)\b\s*[:=]/)
  })

  it('was made a quarter of an hour ago, but not before today began (Moscow)', () => {
    expect(sampleCreatedAt(at('2026-11-03T10:00:00Z')).toISOString()).toBe('2026-11-03T09:45:00.000Z')
    // 00:05 in Moscow: the day began five minutes ago.
    expect(sampleCreatedAt(at('2026-11-02T21:05:00Z')).toISOString()).toBe('2026-11-02T21:00:00.000Z')
  })

  it('has two messages of the mentor, in order and never later than now', () => {
    const now = at('2026-11-03T10:00:00Z')
    const [hello, ask] = sampleMessages(now)
    expect(hello.at.getTime()).toBeLessThan(ask.at.getTime())
    expect(ask.at.getTime()).toBeLessThanOrEqual(now.getTime())
    expect(ask.text).toBe('Вопросы по задаче пишите здесь.')
    // Right after midnight nothing lies in the future.
    const early = at('2026-11-02T21:00:30Z')
    for (const message of sampleMessages(early)) expect(message.at.getTime()).toBeLessThanOrEqual(early.getTime())
  })

  it('shows times of Moscow', () => {
    expect(formatClock(at('2026-11-03T10:05:00Z'))).toBe('13:05')
    expect(formatMoment(at('2026-11-03T10:05:00Z'))).toMatch(/^3 ноября.*13:05$/)
  })
})

describe('the history', () => {
  const now = at('2026-11-03T10:00:00Z')
  const me = { firstName: 'Иван', lastName: 'Петров' }

  it('holds only the making of the task until «Взять в работу»', () => {
    expect(sampleHistory({ now, me, acceptedAt: null })).toEqual([
      { id: 'created', at: sampleCreatedAt(now), who: 'Наставник', what: 'поставил задачу' },
    ])
  })

  it('then says who took it into work, the newest first', () => {
    const acceptedAt = at('2026-11-03T10:02:00Z')
    const history = sampleHistory({ now, me, acceptedAt })
    expect(history.map((event) => `${event.who} ${event.what}`)).toEqual(['Иван Петров взял(а) в работу', 'Наставник поставил задачу'])
    expect(history[0]!.at).toBe(acceptedAt)
    expect(history[0]!.at.getTime()).toBeGreaterThan(history[1]!.at.getTime())
  })

  it('names a person without a surname by the name alone', () => {
    const [started] = sampleHistory({ now, me: { firstName: 'Собственник', lastName: '' }, acceptedAt: now })
    expect(started!.who).toBe('Собственник')
  })
})
