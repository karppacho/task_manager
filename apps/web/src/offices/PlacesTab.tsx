import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { type Task, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { holdScroll, useLayers } from '../nav'
import { useOpenEmployee } from '../people/EmployeeCardHost'
import { PHONE_QUERY, useMedia } from '../useMedia'
import { canViewerSee, fullName, type Lookup } from '../workspace'
import { EmployeePage } from './EmployeePage'
import { LevelHead } from './LevelHead'
import { createLevelScroll } from './levelScroll'
import { buildPlaceCards, buildTeam, findPeople, groupByUnit, placesScope, searchCards, type PlaceCard } from './model'
import { OfficeTeam } from './OfficeTeam'
import { cardLooks } from './palette'
import { PlaceCards, PlaceSections } from './PlaceCards'
import { SearchField } from './SearchField'
import { TeamList } from './TeamList'
import './offices.css'

export interface PlacesTabProps {
  workspace: WorkspaceDto
  lookup: Lookup
  /** Who is looking: the signed-in user, in the demo the person chosen in «Смотреть как». */
  viewer: UserDto
  /**
   * The place of the search in the header of «Задачи», by «Создать задачу» (decision 02.11): one field for every level, the search
   * of the level on screen. Null for the moment the header is not drawn yet.
   */
  searchSlot: HTMLElement | null
}

/** The levels under the cards: the team of a card (by its key), and the page of one employee. */
type Step = { kind: 'team'; key: string } | { kind: 'person'; id: string }
const isTeam = (step: Step): step is Extract<Step, { kind: 'team' }> => step.kind === 'team'

/**
 * The view «Отделы» of «Задачи» (a tab of «Сотрудники» until 30.10), the screen «Отделы и офисы»: the cards by department and
 * office → «Команда офиса» → the page of an employee. The levels are layers (nav): Back takes them off one at a
 * time, the breadcrumbs and the arrow on a phone do the same by hand. They live in the state, not in the address: rewriteAddress of
 * MainScreen keeps only the parameters it knows.
 */
export function PlacesTab({ workspace, lookup, viewer, searchSlot }: PlacesTabProps) {
  const openEmployee = useOpenEmployee()
  const phone = useMedia(PHONE_QUERY)
  const [path, setPath] = useState<Step[]>([])
  // A query per level: the cards keep theirs while the view is open, a team and a person start empty.
  const [query, setQuery] = useState('')
  const [teamQuery, setTeamQuery] = useState('')
  const [personQuery, setPersonQuery] = useState('')
  useLayers(path.length, (remaining) => setPath((steps) => steps.slice(0, remaining)))

  // A deeper level opens at its top; Back of any kind — the swipe, the system Back, the breadcrumbs, the arrow on a phone — comes
  // back to the place the level was left at (levelScroll.ts, decision 30.10). The page scrolls the window.
  const [scrolls] = useState(createLevelScroll)
  const depth = useRef(path.length)
  useLayoutEffect(() => {
    const deeper = path.length > depth.current
    const back = path.length < depth.current
    depth.current = path.length
    if (deeper) {
      // Only in the next frame: the layers put their history mark in a microtask after this commit, and the browser notes the
      // scroll of the entry it leaves at that moment — it must still be the place of the level left.
      const frame = requestAnimationFrame(() => window.scrollTo({ top: 0 }))
      return () => cancelAnimationFrame(frame)
    }
    const top = back ? scrolls.back(path.length) : null
    // Going back, held past the popstate: a swipe or the system Back has had it before this commit, after the breadcrumbs or the
    // arrow the layers step back by themselves a moment later. The browser's own memory of the entry may be wrong: Chrome keeps
    // the place by an element measured when the deeper level was already drawn, a level bar higher.
    return top === null ? undefined : holdScroll(top)
  }, [path.length, scrolls])

  // The server sends the tasks the viewer sees; the demo sends all of them, so the same rule runs here (as MainScreen does).
  // Filters from Kanban/List (including legacy URL parameters) never narrow this independent view.
  const tasks = useMemo(() => workspace.tasks.filter((task) => !DEMO || canViewerSee(viewer, task, lookup)), [workspace.tasks, viewer, lookup])
  const scope = useMemo(() => placesScope(viewer, lookup), [viewer, lookup])
  const cards = useMemo(() => buildPlaceCards(scope.people, lookup, tasks, lookup.now), [scope, lookup, tasks])

  function openCard(key: string) {
    scrolls.leave(path.length, window.scrollY)
    setTeamQuery('')
    setPath([{ kind: 'team', key }])
  }

  function openPerson(userId: string) {
    openEmployee(userId)
  }

  const top = path[path.length - 1]
  const teamStep = path.find(isTeam)
  const card = teamStep ? cards.find((item) => item.key === teamStep.key) : undefined
  const person = top?.kind === 'person' ? lookup.users.get(top.id) : undefined
  const crumbs = [
    'Отделы и офисы',
    ...(teamStep ? [card?.title ?? 'Команда офиса'] : []),
    ...(top?.kind === 'person' ? [person ? fullName(person) : 'Сотрудник'] : []),
  ]

  let body: ReactNode
  if (top?.kind === 'person') {
    body =
      person && !person.disabled ? (
        <EmployeePage key={person.id} user={person} tasks={tasks} lookup={lookup} viewer={viewer} query={personQuery} />
      ) : (
        <p className="card list-empty">Сотрудник не найден: возможно, его отключили.</p>
      )
  } else if (top?.kind === 'team') {
    body = <OfficeTeam card={card} tasks={tasks} lookup={lookup} viewer={viewer} query={teamQuery} onOpenPerson={openPerson} />
  } else {
    body = (
      <Overview
        cards={cards}
        people={scope.people}
        whole={scope.whole}
        tasks={tasks}
        lookup={lookup}
        viewer={viewer}
        query={query}
        onOpenCard={openCard}
        onOpenPerson={openPerson}
      />
    )
  }

  const search =
    top?.kind === 'person'
      ? { value: personQuery, onChange: setPersonQuery, placeholder: 'Задача', label: 'Поиск по задачам сотрудника' }
      : top?.kind === 'team'
        ? { value: teamQuery, onChange: setTeamQuery, placeholder: 'Имя или роль', label: 'Поиск по имени и роли в команде' }
        : { value: query, onChange: setQuery, placeholder: 'Найти офис или сотрудника', label: 'Поиск по офисам, отделам, именам и ролям' }

  return (
    <div className="offices">
      {searchSlot && createPortal(<SearchField {...search} />, searchSlot)}
      {top && <LevelHead crumbs={crumbs} levelName={top.kind === 'person' ? 'Сотрудник' : (card?.title ?? 'Команда офиса')} phone={phone} onUp={(keep) => setPath((steps) => steps.slice(0, keep))} />}
      {body}
    </div>
  )
}

interface OverviewProps {
  cards: PlaceCard[]
  /** Everyone the screen is about: the search looks through them for names and roles. */
  people: UserDto[]
  whole: boolean
  tasks: Task[]
  lookup: Lookup
  viewer: UserDto
  /** The search of the header, on this level. */
  query: string
  onOpenCard: (key: string) => void
  onOpenPerson: (userId: string) => void
}

/**
 * The first level: the scope, then the cards under their departments; with a query (the field is in the header), the cards whose
 * name matches and the people whose name or role does.
 */
function Overview({ cards, people, whole, tasks, lookup, viewer, query, onOpenCard, onOpenPerson }: OverviewProps) {
  const searching = query.trim() !== ''
  const sections = useMemo(() => groupByUnit(cards, lookup), [cards, lookup])
  // Found cards keep the look they have among all the cards: the colours do not jump while the query is typed.
  const looks = useMemo(() => cardLooks(sections), [sections])
  const foundCards = useMemo(() => searchCards(cards, query), [cards, query])
  const foundTeam = useMemo(() => (searching ? buildTeam(findPeople(people, query), tasks, lookup.now) : []), [searching, people, query, tasks, lookup.now])
  return (
    <>
      <p className="office-scope">{whole ? 'Вся компания' : 'Ваша ветка'}</p>
      {cards.length === 0 ? (
        <p className="card list-empty">Здесь пока никого нет.</p>
      ) : !searching ? (
        <PlaceSections sections={sections} looks={looks} onOpen={onOpenCard} heads={new Map([...lookup.units.values()].flatMap(unit => { const head = unit.headUserId ? lookup.users.get(unit.headUserId) : undefined; return head ? [[unit.id, fullName(head)] as const] : [] }))} />
      ) : foundCards.length === 0 && foundTeam.length === 0 ? (
        <p className="card list-empty">Ничего не нашли.</p>
      ) : (
        <>
          {foundCards.length > 0 && (
            <section className="office-found" aria-label="Найденные отделы и офисы">
              <h2 className="office-section">Отделы и офисы</h2>
              <PlaceCards cards={foundCards} looks={looks} onOpen={onOpenCard} />
            </section>
          )}
          {foundTeam.length > 0 && (
            <section className="office-found" aria-label="Найденные сотрудники">
              <h2 className="office-section">Сотрудники</h2>
              <TeamList team={foundTeam} viewer={viewer} lookup={lookup} onOpenPerson={onOpenPerson} />
            </section>
          )}
        </>
      )}
    </>
  )
}
