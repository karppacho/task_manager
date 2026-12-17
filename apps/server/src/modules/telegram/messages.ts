import { escapeHtml } from './client'

// The texts that leave for Telegram (PM 29.10): the task's title, who did what, the deadline and a link. Never
// the description, the comments or the files, so a notice is built from named parts, not from the stored body
// (which carries a comment's excerpt for declines and returns).

const TITLE_MAX = 200

const clip = (text: string, max = TITLE_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

export type TextFormat = 'html' | 'text'

const bold = (text: string, format: TextFormat) => (format === 'html' ? `<b>${escapeHtml(text)}</b>` : text)
const plain = (text: string, format: TextFormat) => (format === 'html' ? escapeHtml(text) : text)

export interface Notice {
  /** «Задача завершена · Иван Петров»: what happened and who did it. */
  title: string
  /** The task the notice is about; null for chat notices. */
  taskTitle: string | null
  /** «срок 30 окт, 15:00» */
  due: string | null
  url: string
}

/** One notice sent «Сразу». */
export function noticeMessage({ title, taskTitle, due, url }: Notice): string {
  const lines = [bold(clip(title), 'html')]
  if (taskTitle) lines.push(`«${escapeHtml(clip(taskTitle))}»`)
  if (due) lines.push(escapeHtml(due))
  lines.push(escapeHtml(url))
  return lines.join('\n')
}

/** One line of a summary: a task (or a notice) with a short note and a link. */
export interface SummaryEntry {
  title: string
  note: string | null
  url: string
}

export interface SummarySection {
  heading: string
  entries: SummaryEntry[]
}

/** Entries shown per section; the rest is counted. */
const SECTION_MAX = 100

/**
 * The 18:00 summary in Telegram and the daily_summary tool of the AI assistants are one text: sections of tasks
 * with their links. `html` is for Telegram's HTML mode (escaped), `text` for the tool; the words are the same.
 */
export function renderSummary(heading: string, sections: SummarySection[], format: TextFormat): string {
  const blocks = [bold(heading, format)]
  for (const section of sections) {
    if (section.entries.length === 0) continue
    const lines = [bold(`${section.heading} (${section.entries.length})`, format)]
    for (const entry of section.entries.slice(0, SECTION_MAX)) {
      const note = entry.note ? ` — ${plain(clip(entry.note), format)}` : ''
      lines.push(`• «${plain(clip(entry.title), format)}»${note}`, `  ${plain(entry.url, format)}`)
    }
    if (section.entries.length > SECTION_MAX) lines.push(`… и ещё ${section.entries.length - SECTION_MAX}`)
    blocks.push(lines.join('\n'))
  }
  return blocks.join('\n\n')
}

/** What a person is told when there is nothing to list. */
export const EMPTY_SUMMARY = 'Ничего нового за этот день.'

export const HINT_TEXT =
  'Я присылаю уведомления из Task manager и переписку не веду. Подключить меня можно в приложении: откройте свою карточку сотрудника и нажмите «Подключить Telegram».'
export const linkedText = (name: string) =>
  `Готово, подключено к ${escapeHtml(name)}. Сюда будут приходить уведомления из Task manager. Что именно присылать — в настройках уведомлений в приложении. Это не вы? Отключите Telegram в приложении.`
export const BAD_CODE_TEXT = 'Код не подошёл или устарел. Нажмите «Подключить Telegram» в приложении ещё раз.'
export const TEST_TEXT = 'Тестовое сообщение из Task manager: Telegram подключён.'
