import { useEffect, useState } from 'react'

const MINUTE_MS = 60_000

/** The part of `document` the clock needs; a test passes its own. */
export interface ClockPage {
  visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/**
 * Calls `onTick` just after every minute begins, and at once when the tab becomes visible again: a phone freezes the timers of a hidden
 * page, so the clock may have jumped far (a screen left open over midnight). Returns the function that stops it.
 */
export function watchMinutes(onTick: () => void, page: ClockPage = document): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let visible = page.visibilityState === 'visible'
  const schedule = () => {
    clearTimeout(timer)
    if (!visible) return
    // A little past the minute: a timer that fires a moment early would leave the old minute on the screen for one more.
    timer = setTimeout(() => {
      if (!visible) return
      onTick()
      schedule()
    }, MINUTE_MS - (Date.now() % MINUTE_MS) + 20)
  }
  const onVisible = () => {
    const next = page.visibilityState === 'visible'
    if (next === visible) return
    visible = next
    clearTimeout(timer)
    if (visible) { onTick(); schedule() }
  }
  page.addEventListener('visibilitychange', onVisible)
  schedule()
  return () => {
    clearTimeout(timer)
    page.removeEventListener('visibilitychange', onVisible)
  }
}

/** Both moments fall in the same minute: a tick inside it changes nothing on the screen. */
export const sameMinute = (a: Date, b: Date): boolean => Math.floor(a.getTime() / MINUTE_MS) === Math.floor(b.getTime() / MINUTE_MS)

/**
 * The current moment, kept in step with the clock: it moves on at the start of every minute and when the tab comes back. The same
 * object while the minute stays, so what is built from it (the board's «Сегодня», «Просрочено») is not recalculated for nothing.
 */
export function useClock(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(
    () =>
      watchMinutes(() =>
        setNow((current) => {
          const next = new Date()
          return sameMinute(current, next) ? current : next
        }),
      ),
    [],
  )
  return now
}
