import { describe, expect, it } from 'vitest'
import { UsageError } from './args'
import { pickClients, type DirectoryUser } from './roster'

/** The shape of the seed: the owner, 6 directors, 14 managers (under the directors in turn), 80 employees (under the managers in turn). */
function company(directors = 6, managers = 14, employees = 80): DirectoryUser[] {
  const users: DirectoryUser[] = [{ id: 'o', login: 'owner', role: 'owner', managerId: null, disabled: false }]
  for (let i = 1; i <= directors; i += 1) users.push({ id: `d${i}`, login: `dir${String(i).padStart(2, '0')}`, role: 'member', managerId: 'o', disabled: false })
  for (let i = 1; i <= managers; i += 1) {
    users.push({ id: `m${i}`, login: `mgr${String(i).padStart(2, '0')}`, role: 'member', managerId: `d${1 + ((i - 1) % directors)}`, disabled: false })
  }
  for (let i = 1; i <= employees; i += 1) {
    users.push({ id: `e${i}`, login: `emp${String(i).padStart(3, '0')}`, role: 'member', managerId: `m${1 + ((i - 1) % managers)}`, disabled: false })
  }
  return users
}

const countByLevel = (seats: ReturnType<typeof pickClients>) => {
  const counts: Record<number, number> = {}
  for (const seat of seats) counts[seat.level] = (counts[seat.level] ?? 0) + 1
  return counts
}

describe('the clients of a run', () => {
  it('are the owner first and, with ten, one director, one manager and seven employees', () => {
    const seats = pickClients(company(), 10, 'owner')
    expect(seats).toHaveLength(10)
    expect(seats[0]).toEqual({ login: 'owner', level: 0 })
    expect(countByLevel(seats)).toEqual({ 0: 1, 1: 1, 2: 1, 3: 7 })
  })

  it('are all different people while there are people', () => {
    for (const count of [1, 2, 10, 50, 100]) {
      const logins = pickClients(company(), count, 'owner').map((seat) => seat.login)
      expect(logins).toHaveLength(count)
      expect(new Set(logins).size).toBe(count)
    }
  })

  it('are a hundred out of a hundred and one: every director and manager among them', () => {
    const seats = pickClients(company(), 100, 'owner')
    const counts = countByLevel(seats)
    expect(counts[0]).toBe(1)
    expect(counts[1]).toBe(6)
    expect(counts[2]).toBe(14)
    expect(counts[3]).toBe(79)
  })

  it('are spread through the employees, not the first ones', () => {
    const employees = pickClients(company(), 10, 'owner').filter((seat) => seat.level === 3).map((seat) => Number(seat.login.slice(3)))
    expect(Math.min(...employees)).toBeLessThan(15)
    expect(Math.max(...employees)).toBeGreaterThan(65)
  })

  it('are only the owner when only one is asked for', () => {
    expect(pickClients(company(), 1, 'owner')).toEqual([{ login: 'owner', level: 0 }])
  })

  it('skip the disabled and start over when there are more clients than people', () => {
    const users = company(1, 1, 2)
    users[users.length - 1]!.disabled = true // emp002
    const logins = pickClients(users, 6, 'owner').map((seat) => seat.login)
    expect(logins).toEqual(['owner', 'dir01', 'mgr01', 'emp001', 'owner', 'dir01'])
  })

  it('take the owner by role when the login asked for is not there, and refuse when there is none', () => {
    expect(pickClients(company(), 3, 'nikita')[0]!.login).toBe('owner')
    expect(() => pickClients(company().slice(1), 3, 'owner')).toThrow(UsageError)
  })

  it('follow the tree of the directory when its shape is another (a demo company with deeper levels)', () => {
    const users: DirectoryUser[] = [
      { id: 'o', login: 'nikita', role: 'owner', managerId: null, disabled: false },
      { id: 'a', login: 'a', role: 'member', managerId: 'o', disabled: false },
      { id: 'b', login: 'b', role: 'member', managerId: 'a', disabled: false },
      { id: 'c', login: 'c', role: 'member', managerId: 'b', disabled: false },
      { id: 'd', login: 'd', role: 'member', managerId: 'c', disabled: false },
    ]
    expect(pickClients(users, 5, 'nikita').map((seat) => [seat.login, seat.level])).toEqual([['nikita', 0], ['a', 1], ['b', 2], ['c', 3], ['d', 4]])
  })
})
