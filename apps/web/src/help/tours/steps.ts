import { SECTION_TITLES, type Section } from '../../components/sections'
import type { TourContext, TourStep } from '../engine/types'

// Steps many tours share: the way to a section, to «Канбан», to one's own card. They are «переходы»: the person taps the lit
// element, «Далее» taps it for them (engine/types.ts).

/** What «Показать» of a question about the open card says outside one. */
export const IN_OPEN_TASK = 'Показ — из открытой задачи: нажмите «?» в её шапке.'

/** What «Показать» of a question about a section says over an open card (the menu and the page are behind it). */
export const OUTSIDE_TASK = 'Показ — без открытой задачи: закройте её и откройте этот вопрос в «Помощи».'

/** The phone menu, on the way to a section or to one's own card. */
function menuStep(): TourStep {
  return {
    id: 'menu',
    anchor: 'nav.menu',
    kind: 'go',
    title: 'Откройте меню',
    body: 'Разделы — в меню: нажмите ≡ вверху слева или «Далее».',
  }
}

/** The way to `section` from where the person is: nothing when already there; its menu item (on a phone, «≡» first). */
export function goToSection(section: Section, ctx: TourContext, text: { title?: string; body?: string } = {}): TourStep[] {
  if (ctx.section === section) return []
  const label = SECTION_TITLES[section]
  const item: TourStep = {
    id: `to-${section}`,
    anchor: `nav.${section}`,
    kind: 'go',
    to: section,
    title: text.title ?? `Откройте «${label}»`,
    body: text.body ?? `Нажмите «${label}» — или «Далее», и раздел откроется сам.`,
  }
  return ctx.phone ? [menuStep(), item] : [item]
}

/** From «Отделы» to «Канбан», where the chips, the search of tasks and «Фильтры» are. Nothing on «Канбан» and «Список». */
export function goToBoard(ctx: TourContext, text: { title?: string; body?: string } = {}): TourStep[] {
  if (ctx.tasksView !== 'places') return []
  return [
    {
      id: 'to-board',
      anchor: 'nav.view-board',
      kind: 'go',
      title: text.title ?? 'Откройте канбан',
      body: text.body ?? 'Мои задачи, поиск и фильтры — на «Канбане» и в «Списке». Нажмите «Канбан» или «Далее».',
    },
  ]
}

/** One's own card opens on tasks. The profile tab contains the personal data and indicators. */
export function openOwnProfile(ctx: TourContext): TourStep[] {
  const item: TourStep = {
    id: 'to-me',
    anchor: 'nav.me',
    kind: 'go',
    title: 'Откройте свою карточку',
    body: 'Нажмите своё имя внизу меню — или «Далее».',
  }
  const profile: TourStep = {
    id: 'to-employee-profile',
    anchor: 'nav.employee-profile',
    kind: 'go',
    title: 'Откройте «Профиль»',
    body: 'Нажмите вкладку «Профиль» — или «Далее».',
  }
  return ctx.phone ? [menuStep(), item, profile] : [item, profile]
}
