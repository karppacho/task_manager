// Who the simulated clients are. They are taken from the directory the server itself returns (the owner's /api/workspace), so the
// commands need no list of logins and work on any database with a session tok-<login> for every person.
import { buildOrg } from '@task-manager/shared/model'
import { UsageError } from './args'

export interface ClientSeat {
  login: string
  /** Distance from the owner: 0 the owner, 1 directors, … */
  level: number
}

export interface DirectoryUser {
  id: string
  login: string
  role: string
  managerId: string | null
  disabled: boolean
}

/**
 * `count` seats (login and level), the owner first, then every level of the tree in proportion to its size — at least one of
 * each level while there are seats, the rest by the largest group — and within a level people spread evenly through the list.
 * With more clients than people the logins start over (a person may have several tabs open).
 */
export function pickClients(users: readonly DirectoryUser[], count: number, ownerLogin: string): ClientSeat[] {
  const active = users.filter((user) => !user.disabled)
  const owner = active.find((user) => user.login === ownerLogin) ?? active.find((user) => user.role === 'owner')
  if (!owner) throw new UsageError(`В справочнике сервера нет собственника «${ownerLogin}». Укажите его логин: --owner <логин>`)
  const org = buildOrg(users.map((user) => ({ id: user.id, role: user.role === 'owner' ? 'owner' : 'member', managerId: user.managerId, disabled: user.disabled })))

  const levels = new Map<number, string[]>()
  for (const user of active) {
    if (user.id === owner.id) continue
    const level = org.levelOf(user.id)
    levels.set(level, [...(levels.get(level) ?? []), user.login])
  }
  for (const logins of levels.values()) logins.sort()
  const order = [...levels.keys()].sort((a, b) => a - b)

  // Seats of the levels: one each, then by D'Hondt's rule (the next seat goes to the biggest size / (seats + 1)) — never more than people.
  let seats = count - 1
  const taken = new Map(order.map((level) => [level, 0]))
  if (seats >= order.length) {
    for (const level of order) taken.set(level, 1)
    seats -= order.length
  }
  for (; seats > 0; seats -= 1) {
    let best: number | null = null
    let bestScore = 0
    for (const level of order) {
      const size = levels.get(level)!.length
      const score = size / (taken.get(level)! + 1)
      if (taken.get(level)! < size && score > bestScore) {
        best = level
        bestScore = score
      }
    }
    if (best === null) break
    taken.set(best, taken.get(best)! + 1)
  }

  const chosen: ClientSeat[] = [{ login: owner.login, level: org.levelOf(owner.id) }]
  for (const level of order) {
    const logins = levels.get(level)!
    const take = taken.get(level)!
    for (let i = 0; i < take; i += 1) chosen.push({ login: logins[Math.floor(((i + 0.5) * logins.length) / take)]!, level })
  }
  // More clients than people: the same people again, in the same order.
  for (let i = 0; chosen.length < count; i += 1) chosen.push(chosen[i % chosen.length]!)
  return chosen.slice(0, count)
}
