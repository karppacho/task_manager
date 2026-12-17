import { useCallback, useState } from 'react'

/** The stored value when it is one of the allowed ones, otherwise the fallback (a stale value, an edit by hand, nothing stored). */
export function pickChoice<T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T {
  return allowed.find((value) => value === raw) ?? fallback
}

// Storage can be missing or blocked (a private window, site data switched off): then a choice lasts for the visit only.
function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeSetting(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Not remembered; the control still works for this visit.
  }
}

/** A choice that stays on this device, like «Мои задачи» of the board. */
export function useStoredChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => pickChoice(readSetting(key), allowed, fallback))
  const choose = useCallback(
    (next: T) => {
      writeSetting(key, next)
      setValue(next)
    },
    [key],
  )
  return [value, choose]
}
