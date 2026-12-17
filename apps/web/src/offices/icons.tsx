import type { ReactNode } from 'react'
import { normalizeSearch } from '@task-manager/shared/model'
import { NO_UNIT_TITLE } from './model'

/** What a department is drawn as. */
export type IconName = 'headset' | 'key' | 'document' | 'wrench' | 'megaphone' | 'laptop' | 'calculator' | 'people' | 'briefcase' | 'building' | 'person'

// The first line that fits a name wins, in the order of the rules. `stems` are parts of a word («поддерж» finds «служба поддержки»);
// `words` are whole words, for the short names that sit inside longer ones («ит» is in «кредит», «hr» in «chrome»).
const RULES: { icon: IconName; stems: string[]; words?: string[] }[] = [
  { icon: 'headset', stems: ['поддерж'] },
  { icon: 'key', stems: ['дизайн'] },
  { icon: 'document', stems: ['закуп'] },
  { icon: 'wrench', stems: ['техническ', 'сервис', 'ремонт', 'склад'] },
  { icon: 'megaphone', stems: ['маркетинг', 'реклам'] },
  { icon: 'laptop', stems: [], words: ['ит', 'it'] },
  { icon: 'calculator', stems: ['бухгалтер', 'финанс'] },
  { icon: 'people', stems: ['кадр', 'персонал'], words: ['hr'] },
  { icon: 'briefcase', stems: ['операцион', 'управлен'] },
]

/** The icon of a department by its name, in any case; «Без отдела» is a person and a name nothing fits is a building. */
export function departmentIcon(name: string): IconName {
  const text = normalizeSearch(name).trim()
  if (text === normalizeSearch(NO_UNIT_TITLE)) return 'person'
  const words = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const rule = RULES.find((item) => item.stems.some((stem) => text.includes(stem)) || item.words?.some((word) => words.includes(word)))
  return rule?.icon ?? 'building'
}

// 24 × 24, a 1.75 line with round ends, as the icons of the menu (components/Sidebar.tsx).
const DRAWINGS: Record<IconName, ReactNode> = {
  headset: (
    <>
      <path d="M3 14v-2a9 9 0 0 1 18 0v5a4 4 0 0 1-4 4h-4" />
      <rect x="3" y="12" width="4" height="6" rx="1.5" />
      <rect x="17" y="12" width="4" height="6" rx="1.5" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15.5" r="4.5" />
      <path d="M11.2 12.3L20.5 3M16.8 6.7l2.4 2.4M14.2 9.3l2.2 2.2" />
    </>
  ),
  document: (
    <>
      <path d="M7 3h6.5L19 8.5V19a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M13.5 3v4a1.5 1.5 0 0 0 1.5 1.5h4M8.5 13h7M8.5 16.5h5" />
    </>
  ),
  wrench: <path transform="rotate(45 12 12)" d="M10 2.5H8a1 1 0 0 0-1 1v5a3.5 3.5 0 0 0 3 3.46V19a2 2 0 0 0 4 0v-7.04a3.5 3.5 0 0 0 3-3.46v-5a1 1 0 0 0-1-1h-2v4h-4z" />,
  megaphone: (
    <>
      <path d="M3 10.5v3a1 1 0 0 0 1 1h3.2L15 18.5v-13L7.2 9.5H4a1 1 0 0 0-1 1z" />
      <path d="M8.2 15v3.5a1 1 0 0 0 1 1h1.3a1 1 0 0 0 1-1v-1.8M18 9.2a4 4 0 0 1 0 5.6M20.6 6.8a7.5 7.5 0 0 1 0 10.4" />
    </>
  ),
  laptop: (
    <>
      <rect x="5" y="5" width="14" height="10" rx="1.8" />
      <path d="M2.8 19h18.4" />
    </>
  ),
  calculator: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2.5" />
      <rect x="8" y="6" width="8" height="3.5" rx="0.8" />
      <path d="M8.5 13h.01M12 13h.01M15.5 13h.01M8.5 16.5h.01M12 16.5h.01M15.5 16.5h.01" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5" />
    </>
  ),
  briefcase: (
    <>
      <rect x="3" y="7.5" width="18" height="12" rx="2.5" />
      <path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5M3 12.5h18M11 12.5v2h2v-2" />
    </>
  ),
  building: (
    <>
      <rect x="5" y="3" width="10" height="18" rx="1.5" />
      <path d="M15 10h2.5a1.5 1.5 0 0 1 1.5 1.5V21M3 21h18M8.5 7h.01M11.5 7h.01M8.5 11h.01M11.5 11h.01M8.5 15h.01M11.5 15h.01" />
    </>
  ),
  person: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>
  ),
}

export function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {DRAWINGS[name]}
    </svg>
  )
}

/** The arrow of a card: «›». */
export function ChevronRight({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 5l7 7-7 7" />
    </svg>
  )
}
