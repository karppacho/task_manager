import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { buildOrg, normalizeSearch, type Org } from '@task-manager/shared/model'
import { asc } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { offices, units } from '../../db/schema'
import { fail, type Directory } from '../common'

/** Units, offices and the company tree for the read tools. */

export interface UnitRef {
  id: string
  name: string
}

/** The same list the web's directory carries (reference data, not tasks). */
export function loadUnits(db: Db): Promise<UnitRef[]> {
  return db.select({ id: units.id, name: units.name }).from(units).orderBy(asc(units.sort), asc(units.name))
}

/** The offices of the web's directory: places shared by departments. */
export function loadOffices(db: Db): Promise<UnitRef[]> {
  return db.select({ id: offices.id, name: offices.name }).from(offices).orderBy(asc(offices.sort), asc(offices.name))
}

/** The tree of the loaded directory; disabled people stay in it, as in the web. */
export function orgOf(dir: Directory): Org {
  return dir.org ?? buildOrg([...dir.byId.values()])
}

const normalize = (value: string) => normalizeSearch(value).replace(/\s+/g, ' ').trim()

/** A unit by what the user said: the exact name, else the one unit that has every word of it. */
export function pickUnit(input: string, all: readonly UnitRef[], field = 'unit'): { unit: UnitRef } | { error: CallToolResult } {
  const wanted = normalize(input)
  const exact = all.filter((unit) => normalize(unit.name) === wanted)
  if (exact.length === 1) return { unit: exact[0]! }
  const words = wanted.split(' ')
  const partial = exact.length > 1 ? exact : all.filter((unit) => words.every((word) => normalize(unit.name).includes(word)))
  if (partial.length === 1) return { unit: partial[0]! }
  const names = (list: readonly UnitRef[]) => list.map((unit) => `«${unit.name}»`).join(', ')
  if (partial.length > 1) {
    return {
      error: fail(`Название «${input}» подходит нескольким отделам: ${names(partial)}. Спросите у пользователя, какой он имеет в виду.`, {
        code: 'ambiguous_unit',
        category: 'validation',
        field,
        details: { units: partial.map(({ id, name }) => ({ id, name })) },
      }),
    }
  }
  return {
    error: fail(`Отдел «${input}» не найден. Есть: ${names(all)}.`, {
      code: 'unknown_unit',
      category: 'validation',
      field,
      details: { units: all.map(({ id, name }) => ({ id, name })) },
    }),
  }
}
