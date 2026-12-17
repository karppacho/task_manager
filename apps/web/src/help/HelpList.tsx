import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  HELP_CATALOG,
  HELP_QUICK_IDS,
  HELP_TOPIC_IDS,
  HELP_TOPICS,
  helpCaps,
  searchQuestions,
  visibleQuestions,
  type HelpQuestion,
  type HelpTopic,
  type UserDto,
} from '@task-manager/shared/model'
import { useFeatures } from '../features'
import { useUrlState } from '../urlState'
import type { Lookup } from '../workspace'
import { useTours } from './engine/TourHost'
import { HelpIcon, HelpTopics } from './HelpTopics'
import './help.css'

/** The questions this person sees: the rights are counted from the company tree, not read from a flag. */
export function useVisibleQuestions(me: UserDto, lookup: Lookup): HelpQuestion[] {
  const { helpTours } = useFeatures()
  return useMemo(() => visibleQuestions(HELP_CATALOG, helpCaps(me, lookup.org, { tours: helpTours })), [me, lookup.org, helpTours])
}

export interface HelpListProps {
  /** The questions this person sees (see visibleQuestions). */
  questions: readonly HelpQuestion[]
  topic: HelpTopic
  onTopic: (topic: HelpTopic) => void
  /** «Коротко о главном» below the questions: the section has it, the window over a task does not. */
  quick?: boolean
  /** A narrow sheet uses the phone topic picker at any window width. */
  compact?: boolean
  /**
   * The open answer lives in the address (`?help=<id>`): the section. The window over a task keeps it to itself,
   * or the answer would stay in the address after the window closes and open again in the section.
   */
  linkable?: boolean
  /** The window opened on one answer (the «?» of «Рейтинг» and «Пульс»): that answer starts open and is brought into view. */
  initialOpenId?: string
  /**
   * «Показать» of an answer. The section starts the tour itself; the window over a task closes first and hands the tour its
   * place (HelpSheet).
   */
  onShow?: (id: string) => void
}

/** Answer lines: a step of a longer answer is a line of its own. */
function Answer({ text, id }: { text: string; id: string }) {
  return (
    <div className="help-answer" id={id}>
      {text.split('\n').map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </div>
  )
}

interface ItemProps {
  item: HelpQuestion
  open: boolean
  onToggle: () => void
  /** Anchor of the element: the quick block repeats questions of the topics, so ids differ by prefix. */
  anchor: string
  /** Shown on search results, where topics are mixed. */
  topicLabel?: string
  /** Under the open answer: «Показать», or why it cannot be shown here. */
  action?: ReactNode
}

function Item({ item, open, onToggle, anchor, topicLabel, action }: ItemProps) {
  return (
    <li className={`help-item${open ? ' is-open' : ''}`} id={anchor}>
      <button type="button" className="help-question" aria-expanded={open} aria-controls={open ? `${anchor}-answer` : undefined} onClick={onToggle}>
        <span className="help-question-text">
          {topicLabel && <span className="help-topic-tag"><HelpIcon name={item.topic} size={14} />{topicLabel}</span>}
          {item.question}
        </span>
        <span className="help-toggle"><HelpIcon name={open ? 'minus' : 'plus'} /></span>
      </button>
      {open && <Answer id={`${anchor}-answer`} text={item.answer} />}
      {open && action}
    </li>
  )
}

/** «Показать» of a question, or the line that says why it cannot run here; nothing without a tour. */
function ShowAction({ verdict, onShow }: { verdict: boolean | string; onShow: () => void }) {
  if (verdict === true) {
    return (
      <div className="help-show">
        <button type="button" className="btn btn-secondary" onClick={onShow}>
          Показать
        </button>
      </div>
    )
  }
  if (typeof verdict === 'string') return <p className="help-show help-show-note">{verdict}</p>
  return null
}

/** The question of an item and its first lines (about 160 px) lie inside the visible part of the window around it. */
function startsInView(item: Element): boolean {
  const dialog = item.closest('dialog')
  const port = dialog?.getBoundingClientRect()
  const box = item.getBoundingClientRect()
  const top = dialog?.querySelector('.panel-head')?.getBoundingClientRect().bottom
    ?? document.querySelector('.mobile-bar')?.getBoundingClientRect().bottom ?? 0
  return box.top >= top && Math.min(box.bottom, box.top + 160) <= (port?.bottom ?? window.innerHeight)
}

/**
 * The questions of «Помощь», one list for the section and for the window over a task: search, topic switcher,
 * an answer opens in place. `?help=<id>` in the address opens an answer and scrolls to it.
 */
export function HelpList({ questions, topic, onTopic, quick, compact = false, linkable, initialOpenId, onShow }: HelpListProps) {
  const root = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const prefix = compact ? 'help-sheet-' : 'help-'
  // `?help=<id>` opens an answer; its tour runs only on a tap of «Показать» (a layer opened without a tap is skipped by the
  // iPhone's swipe back, WebKit 248303).
  const tours = useTours()
  const action = (id: string) =>
    tours ? <ShowAction verdict={tours.availability(id)} onShow={() => (onShow ? onShow(id) : tours.start(id))} /> : null
  const [query, setQuery] = useState('')
  const [linkedId, setLinkedId] = useUrlState<string>('help', '')
  const [ownId, setOwnId] = useState(initialOpenId ?? '')
  const openId = linkable ? linkedId : ownId
  const setOpenId = linkable ? setLinkedId : setOwnId
  // The quick block is its own list: opening there must not open the same question in the main list.
  const [quickOpen, setQuickOpen] = useState<string | null>(null)

  const searching = query.trim() !== ''
  const topics = useMemo(() => HELP_TOPIC_IDS
    .map(id => ({ id, count: questions.filter(item => item.topic === id).length }))
    .filter(({ count }) => count > 0), [questions])
  const shown = useMemo(
    () => (searching ? searchQuestions(questions, query) : questions.filter((item) => item.topic === topic)),
    [questions, query, searching, topic],
  )
  const quickItems = useMemo(
    () => HELP_QUICK_IDS.map((id) => questions.find((item) => item.id === id)).filter((item): item is HelpQuestion => !!item),
    [questions],
  )

  // A link to an answer from another topic switches to it.
  const linked = openId ? questions.find((item) => item.id === openId) : undefined
  useEffect(() => {
    if (linked && linked.topic !== topic) onTopic(linked.topic)
    // Only when the address names another answer, not on every switch of topics.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked?.id])

  // ... and scrolls to it once it is on screen. A list inside a window is not on screen yet when its effects run:
  // the window opens in the effect of its own parent, a moment later — hence the frame. It looks in its own list, not
  // in the page: the ids are global and a section «Помощь» may stand behind the window.
  useEffect(() => {
    if (!linked || searching || linked.topic !== topic) return
    const frame = requestAnimationFrame(() => {
      const item = root.current?.querySelector(`[id="${prefix}${linked.id}"]`)
      if (!item) return
      // Keep search and topic controls in view when the start of the answer is already visible.
      if (!startsInView(item)) item.scrollIntoView({ block: 'start' })
    })
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked?.id, topic])

  function changeQuery(value: string) {
    setQuery(value)
    if (openId) setOpenId('')
  }

  function clearSearch() {
    changeQuery('')
    search.current?.focus()
  }

  function changeTopic(next: HelpTopic) {
    if (openId) setOpenId('')
    onTopic(next)
    // The topic buttons stay visible even when the previous list was scrolled far down.
    if (compact) root.current?.closest('dialog')?.scrollTo(0, 0)
    else window.scrollTo(0, 0)
  }

  const title = searching ? 'Результаты поиска' : HELP_TOPICS[topic]
  return (
    <div className={`help${compact ? ' help-compact' : ''}${searching ? ' is-searching' : ''}`} ref={root}>
      <div className="search help-search">
        <HelpIcon name="search" size={18} />
        <input ref={search} type="search" placeholder="Поиск по всем разделам" aria-label="Поиск по вопросам"
          value={query} onChange={(event) => changeQuery(event.target.value)} />
        {query && (
          <button type="button" className="help-clear" aria-label="Очистить поиск" onClick={clearSearch}>
            <HelpIcon name="clear" />
          </button>
        )}
      </div>

      {!searching && topics.length > 0 && (
        <HelpTopics topics={topics} topic={topic} onTopic={changeTopic} compact={compact} />
      )}

      <div className="help-sections">
        <section className="card help-questions" aria-label={title}>
          <h2 className="help-title" aria-live="polite" aria-atomic="true">
            <HelpIcon name={searching ? 'search' : topic} size={20} />
            <span>{title}</span>
            <span className="help-count">{shown.length}</span>
          </h2>
          {shown.length === 0 ? (
            <div className="help-empty">
              {searching ? (
                <>
                  <HelpIcon name="search" size={25} />
                  <h3>Ничего не нашли</h3>
                  <p>Попробуйте другие слова или сократите запрос.</p>
                  <button type="button" className="btn btn-primary" onClick={clearSearch}>Очистить поиск</button>
                </>
              ) : <p>Для этого раздела тексты пока не готовы.</p>}
            </div>
          ) : (
            <ul className="help-list" aria-label={searching ? 'Найденные вопросы' : title}>
              {shown.map((item) => (
                <Item
                  key={item.id}
                  item={item}
                  anchor={`${prefix}${item.id}`}
                  open={openId === item.id}
                  onToggle={() => setOpenId(openId === item.id ? '' : item.id)}
                  topicLabel={searching ? HELP_TOPICS[item.topic] : undefined}
                  action={action(item.id)}
                />
              ))}
            </ul>
          )}
        </section>

        {quick && !searching && quickItems.length > 0 && (
          <section className="card help-quick" aria-label="Коротко о главном">
            <h2 className="help-title"><HelpIcon name="quick" size={20} />Коротко о главном</h2>
            <ul className="help-list">
              {quickItems.map((item) => (
                <Item
                  key={item.id}
                  item={item}
                  anchor={`help-quick-${item.id}`}
                  open={quickOpen === item.id}
                  onToggle={() => setQuickOpen(quickOpen === item.id ? null : item.id)}
                  action={action(item.id)}
                />
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}
