import { ChevronRight, Icon, departmentIcon } from './icons'
import { NO_UNIT_TITLE, overdueText, peopleText, tasksText, type PlaceCard, type PlaceSection } from './model'
import { sectionTint, tintClass, type CardLook } from './palette'

const PLAIN_LOOK: CardLook = { tint: sectionTint(0), shade: 0, unit: NO_UNIT_TITLE }

// The first department is what the «Помощь» tour of «Отделы» points at (help/anchors.test.ts finds names written `anchor: '…'`):
// a department with its cards is a few hundred pixels, all the departments together are taller than any screen.
const TOUR_SECTION = { index: 0, anchor: 'tasks.offices' } as const

interface CardsProps {
  cards: PlaceCard[]
  /** By the key of a card: its family, its light background and the department whose icon it wears (cardLooks). */
  looks: ReadonlyMap<string, CardLook>
  onOpen: (key: string) => void
}

/**
 * A grid of cards: «Поддержка · Офис 1 — 12 сотрудников · 30 задач» with a red «3 просрочены». The whole card is the button that
 * opens the team of the card; on the left the round icon of the department, on the right the arrow.
 */
export function PlaceCards({ cards, looks, onOpen }: CardsProps) {
  return (
    <ul className="office-cards">
      {cards.map((card) => {
        const look = looks.get(card.key) ?? PLAIN_LOOK
        return (
          <li key={card.key}>
            <button type="button" className={`office-card ${tintClass(look.tint)}${look.shade === 1 ? ' is-alt' : ''}`} onClick={() => onOpen(card.key)}>
              <span className="office-card-icon">
                <Icon name={departmentIcon(look.unit)} />
              </span>
              <span className="office-card-body">
                <span className="office-card-title">{card.title}</span>
                {card.address && <span className="office-card-facts">{card.address}</span>}
                <span className="office-card-facts">
                  {peopleText(card.members.length)} · {tasksText(card.tasks)}
                </span>
                {card.overdue > 0 && <span className="office-flag is-late">{overdueText(card.overdue)}</span>}
              </span>
              <span className="office-card-arrow">
                <ChevronRight />
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** The cards under the departments they belong to; each section has a family of its own, in order. */
export function PlaceSections({ sections, looks, onOpen, heads }: { sections: PlaceSection[]; looks: ReadonlyMap<string, CardLook>; onOpen: (key: string) => void; heads?: ReadonlyMap<string, string> }) {
  return (
    <div className="office-units">
      {sections.map((section, index) => (
        <section
          key={section.key}
          className={`office-unit ${tintClass(sectionTint(index))}`}
          aria-label={section.title}
          data-help={index === TOUR_SECTION.index ? TOUR_SECTION.anchor : undefined}
        >
          <h2 className="office-unit-head">
            <span className="office-badge">
              <Icon name={departmentIcon(section.title)} size={20} />
            </span>
            {section.title}
          </h2>
          {heads?.get(section.key) && <p className="muted">Руководитель: {heads.get(section.key)}</p>}
          <PlaceCards cards={section.cards} looks={looks} onOpen={onOpen} />
        </section>
      ))}
    </div>
  )
}
