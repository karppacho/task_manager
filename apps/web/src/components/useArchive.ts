import { useCallback, useEffect, useRef, useState } from 'react'
import type { Task } from '@task-manager/shared/model'
import { api } from '../api'
import { emptyFeed, feedKey, hasMorePages, loadNextPage, type ArchiveFeed, type ArchivePlan } from '../archive'
import { contentGeneration, useContentGeneration } from '../personalData'

/** A search or a period is typed in pieces: the first page is asked for when the typing stops. */
const AUTO_DELAY_MS = 300

interface PageRequest {
  key: string
  loading: boolean
  error: unknown
}

export interface ArchiveState {
  /** The top-level tasks of the pages loaded so far, newest completion first. */
  tasks: Task[]
  /** A page is on its way. */
  loading: boolean
  /** The last page did not come. */
  error: unknown
  /** More pages can come: «Показать ещё». */
  hasMore: boolean
  /** The next page; nothing while one is on its way. */
  more: () => void
}

/**
 * The pages of the archive for `plan` («Долг» 16): the first when the plan says so (`auto`) or at «Показать ещё», then one per tap.
 * Another query starts over. Every page also goes to the extra tasks (`keep`), so a card of any of its tasks opens.
 */
export function useArchive(plan: ArchivePlan | null, doneSince: string | undefined, keep: (tasks: readonly Task[]) => void): ArchiveState {
  const revision = useContentGeneration()
  const key = plan ? `${revision}:${feedKey(plan.query)}` : ''
  const [stored, setStored] = useState<ArchiveFeed>(() => emptyFeed(key))
  const [request, setRequest] = useState<PageRequest | null>(null)
  // Another query than the stored pages' one: they are not its pages.
  const feed = stored.key === key ? stored : emptyFeed(key)
  const own = request?.key === key ? request : null

  // What a page that comes later must still agree with.
  const latest = useRef({ feed, plan, doneSince, key })
  useEffect(() => {
    latest.current = { feed, plan, doneSince, key }
  })
  // The query a page is on its way for: a second tap before the screen shows the first one's state asks nothing.
  const busy = useRef<string | null>(null)

  const more = useCallback(() => {
    const revision = contentGeneration()
    const { feed: now, plan: asked, doneSince: since, key: askedKey } = latest.current
    if (!asked || since === undefined || !hasMorePages(now) || busy.current === askedKey) return
    busy.current = askedKey
    setRequest({ key: askedKey, loading: true, error: null })
    const finish = (outcome: Omit<PageRequest, 'key'>) => {
      if (busy.current === askedKey) busy.current = null
      setRequest((current) => (current?.key === askedKey ? { key: askedKey, ...outcome } : current))
    }
    loadNextPage(now, since, asked.query, api.archive).then(
      ({ feed: next, page }) => {
        if (revision !== contentGeneration()) return finish({ loading: false, error: null })
        if (page) keep(page.tasks)
        // The person has moved on to another query meanwhile: the page is of no use to them.
        if (latest.current.key === askedKey) setStored(next)
        finish({ loading: false, error: null })
      },
      (error: unknown) => finish({ loading: false, error }),
    )
  }, [keep])

  const auto = plan?.auto === true
  const fresh = feed.next === undefined
  const idle = own === null
  useEffect(() => {
    if (!auto || !fresh || !idle) return
    const timer = window.setTimeout(more, AUTO_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [auto, fresh, idle, key, more])

  return {
    tasks: feed.tasks,
    loading: own?.loading === true,
    error: own?.error ?? null,
    hasMore: plan !== null && hasMorePages(feed),
    more,
  }
}
