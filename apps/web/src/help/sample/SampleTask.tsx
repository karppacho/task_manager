import { useEffect, useRef, useState, type ReactNode } from 'react'
import { PRIORITY_LABELS, TASK_STATUS_LABELS, type UserDto } from '@task-manager/shared/model'
import { STATUS_TONE } from '../../components/TaskParts'
import { closeTopLayer } from '../../nav'
import { useOverlayRoot } from '../../nav/overlayRoots'
import { fullName } from '../../workspace'
import {
  SAMPLE_AUTHOR,
  SAMPLE_CHECKLIST,
  SAMPLE_DESCRIPTION,
  SAMPLE_FILE,
  SAMPLE_TITLE,
  formatClock,
  formatMoment,
  sampleCreatedAt,
  sampleDueLabel,
  sampleHistory,
  sampleMessages,
} from './sampleData'
import './sample.css'

export interface SampleTaskProps {
  /** The person going through the overview: the responsible of the made-up task. */
  me: UserDto
  /** The cross, Esc, Back, a tap beside the card. The overview also closes it by its own step and at its end, whatever the reason. */
  onClose: () => void
}

/**
 * The card of a made-up task for the chapter «Учебная задача» of the first-entry overview (help/tours/basics.ts). It lives only in
 * this window while the overview runs: nothing of it is on the server, it sends no request of any kind and keeps nothing. «Взять в
 * работу» changes its status here; every other button only shows. Its anchors (`sample.*`) are the overview's: `sample.accept` is
 * a «переход» — the person taps it, or «Далее» taps it for them.
 *
 * It looks like the real card (components/TaskPanel.tsx, LiveTask.tsx): the same classes, the same blocks in the same order. What the
 * real card does over the network is only drawn here: no field takes the focus (no keyboard comes up on a phone), no file dialog
 * opens, no name or file is a link, the checklist boxes are not for ticking.
 */
export function SampleTask({ me, onClose }: SampleTaskProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  // No layer of its own for Back (independent review 03.11): it lives only under the tour, whose layer Back, the swipe and the
  // system «Назад» close first, and the tour's end closes it (MainScreen). With a layer of its own one swipe made two steps in the
  // history: the tour's, then the registry's own go(-1) for this window.
  // A modal dialog sits above the page: the tour draws inside it.
  useOverlayRoot(dialog)

  // The card is made up when it opens; the only thing the person changes is the moment they take it into work.
  const [opened] = useState(() => new Date())
  const [acceptedAt, setAcceptedAt] = useState<Date | null>(null)
  const accepted = acceptedAt !== null
  const status = accepted ? 'in_progress' : 'new'
  const [hello, ask] = sampleMessages(opened)
  const history = sampleHistory({ now: opened, me, acceptedAt })

  return (
    <dialog
      ref={dialog}
      className="panel sample-card"
      aria-labelledby="sample-title"
      onClose={(e) => {
        e.stopPropagation()
        onClose()
      }}
      onCancel={(e) => {
        e.stopPropagation()
        if (closeTopLayer()) e.preventDefault()
      }}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
    >
      <div className="panel-body">
        <div className="sample-top" data-help="sample.head">
          <div className="panel-head">
            <div className="task-tags">
              <span className={`tag tone-${STATUS_TONE[status]}`}>{TASK_STATUS_LABELS[status]}</span>
              <span className="tag">{PRIORITY_LABELS.medium}</span>
            </div>
            <button type="button" className="panel-close" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
              ✕
            </button>
          </div>
          <div className="panel-title-row">
            <h2 id="sample-title" className="panel-title">
              {SAMPLE_TITLE}
            </h2>
          </div>
        </div>

        <section className="panel-description">
          <h3 className="mono-label">Описание</h3>
          <p className="panel-text">{SAMPLE_DESCRIPTION}</p>
        </section>

        <dl className="panel-facts">
          <Fact label="Ответственный">{fullName(me)}</Fact>
          <Fact label="Постановщик">{SAMPLE_AUTHOR}</Fact>
          <Fact label="Срок" data-help="sample.due">
            <span className="mono due">{sampleDueLabel(opened)}</span>
          </Fact>
          <Fact label="Приоритет">{PRIORITY_LABELS.medium}</Fact>
        </dl>

        <section className="panel-section" data-help="sample.status">
          {/* The real card keeps the status in its head only; here the block names it too, so what changes on «Взять в работу» is in the lit place. */}
          <h3 className="mono-label sample-status-head">
            Статус <span className={`tag tone-${STATUS_TONE[status]}`}>{TASK_STATUS_LABELS[status]}</span>
          </h3>
          <div className="panel-actions">
            {accepted ? (
              <button type="button" className="chip chip-accent" disabled>
                Завершить
              </button>
            ) : (
              <>
                <button type="button" className="chip chip-accent" data-help="sample.accept" onClick={() => setAcceptedAt((at) => at ?? new Date())}>
                  Взять в работу
                </button>
                {/* Only for show: «Отказаться» of a made-up task asks nothing and sends nothing. */}
                <button type="button" className="chip" data-help="sample.decline" aria-disabled="true">
                  Отказаться
                </button>
              </>
            )}
          </div>
          {accepted && (
            <>
              <h3 className="mono-label sample-subhead">Перенос срока</h3>
              <div className="panel-actions">
                <button type="button" className="chip" disabled>
                  Попросить перенос срока
                </button>
              </div>
            </>
          )}
        </section>

        <section className="panel-section" data-help="sample.checklist">
          <h3 className="mono-label">
            Чек-лист{' '}
            <span className="mono muted">
              {SAMPLE_CHECKLIST.filter((item) => item.done).length}/{SAMPLE_CHECKLIST.length}
            </span>
          </h3>
          <ul className="checklist">
            {SAMPLE_CHECKLIST.map((item) => (
              <li key={item.id}>
                <label className="check-row">
                  <input type="checkbox" checked={item.done} disabled />
                  <span className={item.done ? 'is-done' : undefined}>{item.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel-section att" data-help="sample.files" aria-label="Файлы задачи">
          <div className="att-head">
            <h3 className="mono-label">Файлы · 1</h3>
            <button type="button" className="btn btn-secondary btn-sm" aria-disabled="true">
              Прикрепить
            </button>
          </div>
          <ul className="att-list">
            <li className="att-item">
              <span className="att-thumb">
                <span className={`att-badge att-badge-${SAMPLE_FILE.tone}`}>{SAMPLE_FILE.badge}</span>
              </span>
              <div className="att-body">
                <span className="att-name">{SAMPLE_FILE.name}</span>
                <span className="att-meta">
                  {SAMPLE_FILE.size} · {SAMPLE_AUTHOR} · {formatClock(sampleCreatedAt(opened))}
                </span>
              </div>
            </li>
          </ul>
        </section>

        <section className="panel-section" data-help="sample.chat">
          <span className="mono-label">Обсуждение</span>
          <div className="chat">
            <div className="chat-list">
              <div className="chat-row">
                <article className="chat-msg">
                  <span className="avatar chat-avatar" aria-hidden="true">
                    {SAMPLE_AUTHOR.charAt(0)}
                  </span>
                  <div className="chat-msg-main">
                    <header className="chat-msg-head">
                      <span className="chat-msg-name">{SAMPLE_AUTHOR}</span>
                      <time className="chat-msg-time">{formatClock(hello.at)}</time>
                    </header>
                    <p className="chat-msg-body">{hello.text}</p>
                  </div>
                </article>
              </div>
              <div className="chat-row">
                {/* The same author a minute later: no name and no circle, as in the real chat. */}
                <article className="chat-msg is-compact">
                  <time className="chat-msg-side">{formatClock(ask.at)}</time>
                  <div className="chat-msg-main">
                    <p className="chat-msg-body">{ask.text}</p>
                  </div>
                </article>
              </div>
            </div>
            <div className="chat-composer">
              <div className="chat-composer-row">
                <button type="button" className="chat-attach" aria-label="Прикрепить файл" aria-disabled="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9-9a3.7 3.7 0 0 1 5.2 5.2l-9 9a1.8 1.8 0 0 1-2.6-2.6l8.3-8.3" />
                  </svg>
                </button>
                {/* Not a field: nothing to focus, nothing to type into. */}
                <div className="chat-input sample-input" aria-hidden="true">
                  Сообщение
                </div>
                <button type="button" className="chat-send" aria-label="Отправить" disabled>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </section>

        <section className="panel-section" data-help="sample.history">
          <h3 className="mono-label">История</h3>
          <ul className="history">
            {history.map((event) => (
              <li key={event.id}>
                <span className="mono muted">{formatMoment(event.at)}</span>
                <span>
                  {event.who} {event.what}
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </dialog>
  )
}

/** A row of the facts, the way the real card draws it (components/InlineFields.tsx), with no pencil: nothing here changes. */
function Fact({ label, children, 'data-help': help }: { label: string; children: ReactNode; 'data-help'?: string }) {
  return (
    <div className="panel-fact" data-help={help}>
      <dt className="mono-label">{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}
