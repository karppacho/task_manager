import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { isBasicsStepId } from '@task-manager/shared/model'
import { PRODUCT_NAME } from '../../brand'
import type { Section } from '../../components/Sidebar'
import { useFeatures } from '../../features'
import { closeTopLayer, useLayer } from '../../nav'
import { layers } from '../../nav/layers'
import { topOverlayRoot, useOverlayRoot } from '../../nav/overlayRoots'
import { updateState } from '../../pwa/register'
import { useTours, type Tours } from '../engine/TourHost'
import { changeOnboarding, loadOnboarding } from './api'
import './onboarding.css'

/** The person the welcome was considered for on this page: once per entry, not again when the screen mounts twice (StrictMode). */
let consideredFor: string | null = null

export interface OnboardingOfferProps {
  /** The signed-in person. */
  meId: string
  /** Something holds the screen when the answer comes: an open task, the feed, a form, a note about a link. */
  busy: boolean
  onNavigate: (section: Section) => void
}

/**
 * The first-entry overview around the tours: the welcome at the entry, the progress of the
 * overview on the server, «Вы освоили основы» at its end.
 */
export function OnboardingOffer({ meId, busy, onNavigate }: OnboardingOfferProps) {
  const { helpTours } = useFeatures()
  const tours = useTours()
  const [open, setOpen] = useState<'welcome' | 'finish' | null>(null)
  const held = useRef(busy)
  useEffect(() => {
    held.current = busy
  })

  // Only at the entry, on a calm screen: not over a window, an open task, the menu or the note of a new version (ТЗ §5). Missed
  // now, it waits for the next entry — it never pops up later in the middle of work.
  useEffect(() => {
    if (!helpTours || consideredFor === meId) return
    consideredFor = meId
    void loadOnboarding(meId).then((state) => {
      if (!state?.offer || held.current || layers().hasLayers() || topOverlayRoot() !== document.body || updateState.needRefresh()) return
      setOpen('welcome')
    })
  }, [helpTours, meId])

  // The overview's progress: every step and its end go to the server; the end shows «Вы освоили основы».
  const watch = tours?.watch
  useEffect(() => {
    if (!watch) return
    return watch('basics', {
      onStep: (id) => void changeOnboarding('step', isBasicsStepId(id) ? id : null),
      onEnd: (reason, id) => {
        if (reason !== 'finished') {
          void changeOnboarding('pause', isBasicsStepId(id) ? id : null)
          return
        }
        void changeOnboarding('complete')
        setOpen('finish')
      },
    })
  }, [watch])

  if (open === 'welcome') {
    return (
      <Welcome
        // The window hands its place in the history to the tour (one handler: the registry sees the same number of layers).
        onShow={() => {
          setOpen(null)
          tours?.start('basics')
        }}
        onLater={() => {
          setOpen(null)
          void changeOnboarding('defer')
        }}
        onSkip={() => {
          setOpen(null)
          void changeOnboarding('skip')
        }}
      />
    )
  }
  if (open === 'finish') return <Finish tours={tours} onClose={() => setOpen(null)} onNavigate={onNavigate} />
  return null
}

/** The welcome (ТЗ §5): the cross, Esc and Back mean «Позже». */
function Welcome({ onShow, onLater, onSkip }: { onShow: () => void; onLater: () => void; onSkip: () => void }) {
  return (
    <OnboardingDialog title={`Добро пожаловать в ${PRODUCT_NAME}`} onClose={onLater}>
      <p className="onboarding-text">
        Покажем задачи, постановку и работу с задачей на учебном примере, сотрудников, уведомления и меню. На телефоне также покажем,
        как добавить «Задачи» на рабочий стол. Около пяти минут; можно прервать и продолжить с той же главы.
      </p>
      <div className="onboarding-actions">
        <button type="button" className="btn btn-primary" data-autofocus="" onClick={onShow}>
          Показать приложение
        </button>
        <button type="button" className="btn btn-secondary" onClick={onLater}>
          Позже
        </button>
      </div>
      <button type="button" className="link-button onboarding-skip" onClick={onSkip}>
        Пропустить знакомство
      </button>
      <p className="onboarding-note">Все инструкции останутся в разделе «Помощь»</p>
    </OnboardingDialog>
  )
}

/**
 * What the end of the overview offers next (ТЗ §6): each only where its tour can run (Telegram — where the server has the bot).
 * The form, push on a phone and installation are chapters of the overview now.
 */
const NEXT: readonly { id: string; title: string; text: string }[] = [
  { id: 'profile-card', title: 'Профиль и график', text: 'Своя карточка: фото, контакты и график работы.' },
  { id: 'telegram-connect', title: 'Telegram', text: 'Уведомления в Telegram: что приходит и как подключить бота.' },
]

function Finish({ tours, onClose, onNavigate }: { tours: Tours | null; onClose: () => void; onNavigate: (section: Section) => void }) {
  return (
    <OnboardingDialog title="Вы освоили основы" onClose={onClose}>
      <p className="onboarding-text">Теперь можно перейти к работе. Если понадобится подсказка, откройте «Помощь».</p>
      <ul className="onboarding-next">
        <li className="onboarding-card is-text">
          <strong>Подсказки в задаче</strong>
          <span>В любой задаче «?» в шапке покажет кнопки именно этой задачи.</span>
        </li>
        {NEXT.filter((card) => tours?.availability(card.id) === true).map((card) => (
          <li key={card.id}>
            <button
              type="button"
              className="onboarding-card"
              onClick={() => {
                onClose()
                tours?.start(card.id)
              }}
            >
              <strong>{card.title}</strong>
              <span>{card.text}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="onboarding-actions">
        <button
          type="button"
          className="btn btn-primary"
          data-autofocus=""
          onClick={() => {
            onClose()
            onNavigate('tasks')
          }}
        >
          Перейти к задачам
        </button>
      </div>
    </OnboardingDialog>
  )
}

/**
 * A window in the middle of the screen (at the bottom on a phone), on a native modal dialog like `Sheet`: the cross, a tap beside
 * it, Esc and Back close it. Opened at the entry without a tap, its mark in the history waits for the first tap (nav/layers.ts).
 */
function OnboardingDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    // The main button, not the cross, takes the focus.
    element.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [])
  useLayer(true, onClose)
  // A modal dialog sits above the page: a tour started from it draws in whatever is on top once it is gone.
  useOverlayRoot(dialog)

  return (
    <dialog
      ref={dialog}
      className="onboarding"
      aria-labelledby={titleId}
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
      <div className="onboarding-body">
        <button type="button" className="panel-close onboarding-close" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
          ✕
        </button>
        <h2 id={titleId} className="onboarding-title">
          {title}
        </h2>
        {children}
      </div>
    </dialog>
  )
}
