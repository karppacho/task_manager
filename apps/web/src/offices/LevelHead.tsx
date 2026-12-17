import { Fragment } from 'react'

interface Props {
  /** The levels from «Отделы и офисы» to the current one; crumb `i` leaves the first `i` steps open when it is chosen. */
  crumbs: string[]
  /** The name of the level, drawn in the bar on a phone: the title of the card for its team («Служба поддержки · Офис 1»), «Сотрудник». */
  levelName: string
  phone: boolean
  /** Goes up to the level with this many steps open (0 = the cards). Back does the same through the layers. */
  onUp: (depth: number) => void
}

/** Where the screen is: breadcrumbs on a computer, a bar with the arrow back and the name of the level on a phone. */
export function LevelHead({ crumbs, levelName, phone, onUp }: Props) {
  if (phone) {
    const parent = crumbs[crumbs.length - 2] ?? crumbs[0]
    return (
      <div className="office-bar">
        <button type="button" className="office-back" aria-label={`Назад: ${parent}`} onClick={() => onUp(crumbs.length - 2)}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <h2 className="office-bar-title">{levelName}</h2>
      </div>
    )
  }
  return (
    <nav className="office-crumbs" aria-label="Уровень экрана">
      {crumbs.map((crumb, index) =>
        index < crumbs.length - 1 ? (
          <Fragment key={index}>
            <button type="button" className="office-crumb" onClick={() => onUp(index)}>
              {crumb}
            </button>
            <span className="office-crumb-sep" aria-hidden="true">
              /
            </span>
          </Fragment>
        ) : (
          <span key={index} className="office-crumb is-current" aria-current="page">
            {crumb}
          </span>
        ),
      )}
    </nav>
  )
}
