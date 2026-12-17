import { useState } from 'react'
import { branchIds, buildTreeRows, searchTree, type TreePerson } from '@task-manager/shared/model'
import { plural } from '../dates'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { findUser, fullName, treePeople, type Lookup } from '../workspace'
import { useOpenEmployee } from './EmployeeCardHost'
import './people.css'
import { divisionTree } from '../structure/presentation'
import { membershipLabel } from '../structure/model'

/** What a «Помощь» tour points at in the tree: its first row, the top of it, stands for all of them (a long tree leaves no room beside it for a hint). */
const FIRST_ROW = { anchor: 'people.tree-person' }

/**
 * Вкладка «Структура» в «Сотрудниках»: the tree built from each person's manager, from the owner down. A
 * branch folds; a click on a person opens their card. On a phone it is the same list with a narrower indent.
 * With a query («Имя или роль», shared with «Список») only the people found and their managers stay, all open, the found ones
 * marked; folding waits until the query is cleared.
 */
export function StructurePage({ lookup, query, employeeDivisionId = null }: { lookup: Lookup; query: string; employeeDivisionId?: string | null }) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [showDisabled, setShowDisabled] = useState(false)
  const openEmployee = useOpenEmployee()
  const scope = divisionTree(treePeople(lookup).filter(person => showDisabled || !person.disabled), employeeDivisionId)
  const people: TreePerson[] = scope.people
  const search = query.trim() ? searchTree(people, query, showDisabled) : null
  const rows = search ? buildTreeRows(search.people, { showDisabled }) : buildTreeRows(people, { collapsed, showDisabled })
  // «N подчинённых» is the number in the whole tree: the found part of it has fewer.
  const reportCounts = search ? new Map(buildTreeRows(people, { showDisabled }).map((row) => [row.id, row.reportCount])) : null
  const hasDisabled = people.some((person) => person.disabled)

  function toggle(id: string) {
    const next = new Set(collapsed)
    if (!next.delete(id)) next.add(id)
    setCollapsed(next)
  }

  return (
    <>
      <div className="toolbar people-structure-bar">
        <button type="button" className="chip" disabled={search !== null} onClick={() => setCollapsed(new Set())}>
          Развернуть всё
        </button>
        <button type="button" className="chip" disabled={search !== null} onClick={() => setCollapsed(new Set(branchIds(people, showDisabled)))}>
          Свернуть всё
        </button>
        {hasDisabled && (
          <button type="button" className={`chip${showDisabled ? ' is-active' : ''}`} aria-pressed={showDisabled} onClick={() => setShowDisabled(!showDisabled)}>
            Отключённые
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="card people-soon">{search ? 'Никого не нашли.' : 'Пока никого нет.'}</p>
      ) : (
        <ul className="card org-tree" aria-label="Структура компании">
          {rows.map((row, index) => {
            const user = findUser(lookup, row.id)
            const foldable = row.reportCount > 0
            const reports = employeeDivisionId ? scope.counts.get(row.id) ?? 0 : reportCounts?.get(row.id) ?? row.reportCount
            const found = search?.found.has(row.id) === true
            return (
              <li key={row.id} className="org-row" style={{ ['--depth' as string]: row.depth }} data-help={index === 0 ? FIRST_ROW.anchor : undefined}>
                {foldable ? (
                  <button
                    type="button"
                    className="org-toggle"
                    aria-expanded={row.expanded}
                    aria-label={`${row.expanded ? 'Свернуть' : 'Развернуть'}: ${fullName(user)}`}
                    disabled={search !== null}
                    onClick={() => toggle(row.id)}
                  >
                    {row.expanded ? '▾' : '▸'}
                  </button>
                ) : (
                  <span className="org-toggle" aria-hidden="true" />
                )}
                <PersonActionRow className={`org-node${user.disabled ? ' is-disabled' : ''}${found ? ' is-match' : ''}`}
                  label={`Открыть сотрудника: ${fullName(user)}`} onSelect={() => openEmployee(row.id)}>
                  <Avatar user={user} />
                  <span className="org-name">{fullName(user)}</span>
                  <span className="muted org-title">{user.jobTitle || 'Роль не указана'}</span>
                  {employeeDivisionId && !scope.matched.has(user.id) ? <span className="tag">Руководитель для контекста</span> : <span className="muted">{membershipLabel(user, lookup.divisions)}</span>}
                  {user.headedUnitIds.length > 0 && <span className="muted">Руководит: {user.headedUnitIds.map(id => lookup.units.get(id)?.name).filter(Boolean).join(', ')}</span>}
                  {user.disabled && <span className="tag tag-cancelled">Отключён</span>}
                  {reports > 0 && (
                    <span className="tag org-count">
                      {reports} {plural(reports, ['подчинённый', 'подчинённых', 'подчинённых'])}
                    </span>
                  )}
                </PersonActionRow>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}
