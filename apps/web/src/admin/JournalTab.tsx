import { useCallback, useEffect, useRef, useState } from 'react'
import { JOURNAL_ACTIONS, type JournalAction, type JournalEntryDto } from '@task-manager/shared/model'
import { ErrorNote } from '../components/ui'
import { adminApi } from './api'
import { JOURNAL_ACTION_LABELS, actorText, describeEntry, journalWhen } from './journalText'
import type { TabProps } from './tabs'
import './admin.css'
import type { Lookup } from '../workspace'

/** Entries per request; «Показать ещё» asks for the next ones by the previous page’s `nextBefore`. */
const PAGE = 20

interface Page {
  items: JournalEntryDto[]
  next: number | null
}

/** «Журнал» (right 10): who did what to whom, newest first, a page at a time, filtered by the kind of action. */
export function JournalTab(_props: TabProps) {
  const [action, setAction] = useState<JournalAction | ''>('')
  const [page, setPage] = useState<Page | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [more, setMore] = useState(false)
  // An answer that comes after the filter changed (or after a newer request) is not the one on screen.
  const sequence = useRef(0)

  const loadFirst = useCallback(async () => {
    const mine = ++sequence.current
    setPage(null)
    setError(null)
    try {
      const answer = await adminApi.journal({ limit: PAGE, action: action || undefined })
      if (mine === sequence.current) setPage({ items: answer.items, next: answer.nextBefore })
    } catch (caught) {
      if (mine === sequence.current) setError(caught)
    }
  }, [action])

  useEffect(() => {
    void loadFirst()
  }, [loadFirst])

  async function loadMore() {
    if (!page || page.next === null || more) return
    const mine = sequence.current
    setMore(true)
    setError(null)
    try {
      const answer = await adminApi.journal({ limit: PAGE, before: page.next, action: action || undefined })
      if (mine !== sequence.current) return
      // Entries written while the page was open shift nothing: pages go by id, never by position.
      setPage((current) => {
        if (!current) return current
        const known = new Set(current.items.map((item) => item.id))
        return { items: [...current.items, ...answer.items.filter((item) => !known.has(item.id))], next: answer.nextBefore }
      })
    } catch (caught) {
      if (mine === sequence.current) setError(caught)
    } finally {
      setMore(false)
    }
  }

  const now = new Date()
  return (
    <section className="card admin-block">
      <h2 className="admin-title">Журнал</h2>
      <div className="admin-filter" data-help="admin.journal-filter">
        <label className="field">
          <span className="field-label">Вид действия</span>
          <select className="input" value={action} onChange={(e) => setAction(e.target.value as JournalAction | '')}>
            <option value="">Все действия</option>
            {JOURNAL_ACTIONS.map((kind) => (
              <option key={kind} value={kind}>
                {JOURNAL_ACTION_LABELS[kind]}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="chip" onClick={() => void loadFirst()}>
          Обновить
        </button>
      </div>
      <ErrorNote error={error} />
      {page === null && error == null && <p className="muted">Загружаем…</p>}
      {page?.items.length === 0 && <p className="muted">{action ? 'Записей такого вида нет.' : 'В журнале пока пусто.'}</p>}
      {page && page.items.length > 0 && (
        <ol className="admin-journal">
          {page.items.map((entry) => (
            <Entry key={entry.id} entry={entry} now={now} lookup={_props.lookup} />
          ))}
        </ol>
      )}
      {page && page.next !== null && (
        <button type="button" className="btn btn-secondary admin-more" disabled={more} onClick={() => void loadMore()}>
          {more ? 'Загружаем…' : 'Показать ещё'}
        </button>
      )}
    </section>
  )
}

/** One entry: when and on what basis, what was done, over whom, by whom, and what it was before and became. */
function Entry({ entry, now, lookup }: { entry: JournalEntryDto; now: Date; lookup: Lookup }) {
  const text = describeEntry(entry, lookup)
  const [open, setOpen] = useState(false)
  return (
    // Every entry has the anchor: a tour lights the first one on the screen.
    <li className="admin-entry" data-help="admin.journal-entry">
      <div className="admin-entry-head">
        <time className="mono-label" dateTime={entry.at}>
          {journalWhen(entry.at, now)}
        </time>
        {text.basis && <span className="tag admin-basis">{text.basis}</span>}
      </div>
      <p className="admin-entry-what">{text.what}</p>
      {text.target && <p className="admin-entry-target">{text.target}</p>}
      <p className="muted">Кто: {actorText(entry)}</p>
      {text.lines.length > 0 && (
        <ul className="admin-entry-lines">
          {text.lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {text.list.length > 0 && (
        <>
          <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Скрыть список' : `Показать, кому какой офис (${text.list.length})`}
          </button>
          {open && (
            <ul className="admin-entry-lines">
              {text.list.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </li>
  )
}
