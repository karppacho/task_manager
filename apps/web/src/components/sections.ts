// The sections of the app and their names, as the menu and the phone's top bar show them. Apart from Sidebar.tsx, so that the
// «Помощь» tours can name them without pulling the menu in: the menu reaches the employee card, its «Помощь» and so the tours.

export type Section = 'overview' | 'my' | 'tasks' | 'review' | 'roadmap' | 'people' | 'team' | 'settings' | 'chat' | 'chats' | 'rating' | 'pulse' | 'admin' | 'help'

export const SECTION_TITLES: Record<Section, string> = {
  overview: 'Обзор',
  my: 'Мои задачи',
  team: 'Обзор',
  tasks: 'Задачи',
  review: 'Проверка',
  roadmap: 'Роадмап',
  people: 'Сотрудники',
  rating: 'Рейтинг',
  pulse: 'Пульс',
  admin: 'Администрирование',
  help: 'Помощь',
  settings: 'Настройки',
  chat: 'Общий чат',
  chats: 'Личные чаты',
}

export const MENU_SECTIONS = ['overview', 'my', 'tasks', 'review', 'roadmap', 'chat', 'chats', 'pulse', 'admin', 'help', 'settings'] as const
export type MenuSection = (typeof MENU_SECTIONS)[number]

/** Historical entries remain real routes; their menu selection follows the current grouping. */
export function menuSection(section: Section): MenuSection {
  if (section === 'people' || section === 'team') return 'overview'
  return section === 'rating' ? 'pulse' : section
}
