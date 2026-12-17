import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { fail } from '../common'

/** Paging helpers of the read tools: opaque cursors and filling a page when a filter drops rows. */

const OPAQUE = /^[A-Za-z0-9_-]{1,600}$/

/** Timestamps as the services hand them out (Postgres microseconds), e.g. 2026-10-27T10:00:00.123456Z. */
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A cursor for the assistant: base64url JSON that it passes back untouched. */
export const encodeCursor = (value: object): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/** The JSON object behind a cursor, or null when it is not one of ours. */
export function decodeCursor(cursor: string): Record<string, unknown> | null {
  if (!OPAQUE.test(cursor)) return null
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** A microsecond timestamp cursor as the chat and notification services return it (`nextBefore`). */
export const isTimestampCursor = (cursor: string): boolean => MICRO_ISO.test(cursor) && !Number.isNaN(Date.parse(cursor))

export function badCursor(tool: string): CallToolResult {
  return fail(`Параметр cursor не распознан: передайте next_cursor из предыдущего ответа ${tool} без изменений или вызовите ${tool} без cursor.`, {
    code: 'validation',
    category: 'validation',
    field: 'cursor',
  })
}

/** One page of a service that pages by `before`; `next` is its cursor for older rows, null at the end. */
export interface PageOf<Item> {
  items: Item[]
  next: string | null
}

const MAX_ROUNDS = 5

/**
 * Up to `limit` rows that pass `keep`, paged through a service that cannot filter (deleted messages, chat
 * notifications, read ones). A service page is taken whole, so `next` points exactly past the last row read.
 * An empty page is not returned while more rows exist (up to MAX_ROUNDS service pages).
 */
export async function collectPages<Item>(
  limit: number,
  before: string | undefined,
  fetch: (before: string | undefined, size: number) => Promise<PageOf<Item>>,
  keep: (item: Item) => boolean,
): Promise<PageOf<Item>> {
  const items: Item[] = []
  let cursor = before
  let next: string | null = null
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const page = await fetch(cursor, limit - items.length)
    items.push(...page.items.filter(keep))
    next = page.next
    if (items.length >= limit || next === null) break
    cursor = next
  }
  return { items, next }
}
