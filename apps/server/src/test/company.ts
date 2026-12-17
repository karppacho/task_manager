import { randomBytes } from 'node:crypto'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { hashToken } from '../auth'
import { sessions, users } from '../db/schema'
import type { TestDb } from './test-db'

/**
 * The test company of the access matrix — the same tree as COMPANY in packages/shared/src/model/testing.ts:
 *
 *   o (owner)
 *   ├ d1 ─ m1 ─ e1, e2, x (disabled)
 *   │    └ l2 (assistant, no reports)
 *   ├ d2 ─ m2 ─ e3, adm (administrator)
 *   └ z  (no manager in the data: counts as under o)
 */
export const COMPANY_TREE = [
  ['o', null],
  ['d1', 'o'],
  ['d2', 'o'],
  ['z', null],
  ['m1', 'd1'],
  ['l2', 'd1'],
  ['e1', 'm1'],
  ['e2', 'm1'],
  ['x', 'm1'],
  ['m2', 'd2'],
  ['e3', 'm2'],
  ['adm', 'm2'],
] as const

export type Person = (typeof COMPANY_TREE)[number][0]
export const PEOPLE: Person[] = COMPANY_TREE.map(([login]) => login)
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

export interface Company {
  ids: Record<Person, string>
  /** Session tokens; the disabled `x` has none. */
  tokens: Partial<Record<Person, string>>
  sessionIds: Partial<Record<Person, string>>
  call(who: Person, method: Method, url: string, payload?: object): Promise<LightMyRequestResponse>
}

/** Inserts the company (managers first) with a session for every active person. */
export async function createCompany(testDb: TestDb, app: FastifyInstance): Promise<Company> {
  const ids = {} as Record<Person, string>
  const tokens: Partial<Record<Person, string>> = {}
  const sessionIds: Partial<Record<Person, string>> = {}
  for (const [login, manager] of COMPANY_TREE) {
    const [user] = await testDb.db
      .insert(users)
      .values({
        login,
        firstName: login.toUpperCase(),
        lastName: 'Тестов',
        role: login === 'o' ? 'owner' : 'member',
        isAdmin: login === 'o' || login === 'adm',
        managerId: manager ? ids[manager] : null,
        jobTitle: `Роль ${login}`,
        passwordHash: 'x',
        disabledAt: login === 'x' ? new Date() : null,
      })
      .returning()
    ids[login] = user!.id
    if (login === 'x') continue
    const token = randomBytes(32).toString('base64url')
    const [session] = await testDb.db.insert(sessions).values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) }).returning({ id: sessions.id })
    sessionIds[login] = session!.id
    tokens[login] = token
  }
  const call: Company['call'] = (who, method, url, payload) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] ?? 'none' } })
  return { ids, tokens, sessionIds, call }
}
