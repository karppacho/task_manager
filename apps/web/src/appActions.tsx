import { createContext, useContext, type ReactNode } from 'react'
import type { Task, UserDto } from '@task-manager/shared/model'

/**
 * What any screen under MainScreen may ask of the app (wave C): the levels of «Отделы» (a view of «Задачи»), «Роадмап» and
 * «Администрирование» reach tasks and the board through it instead of owning their own routes.
 */
export interface AppActions {
  /** The task card over the current screen — a fresh card, not a step inside another one. */
  openTask: (taskId: string) => void
  /**
   * The «Новая задача» form. With `responsibleId` it starts with that person as the responsible and keeps its own draft, so
   * an older draft of the plain form does not replace the choice.
   */
  newTask: (options?: { responsibleId?: string }) => void
  /** «Задачи» narrowed to the tasks of this responsible; closes whatever is open on top. */
  openTasksFor: (userId: string) => void
  /** Loads the workspace again (after a change made outside the board). */
  reload: () => Promise<void>
  /** Who is looking: the signed-in user, in the demo the person chosen in «Смотреть как». */
  viewer: UserDto
  /**
   * A task by id: from what the screen knows, or loaded with its family when the list has not got it (an old done task from a link,
   * «Долг» 16) and kept; null when the server does not give it — «Задача недоступна».
   */
  ensureTask: (taskId: string) => Promise<Task | null>
  /** Tasks the list has not got (a page of the archive) join what the screen knows: their cards open, a reload keeps them. */
  keepTasks: (tasks: readonly Task[]) => void
}

const AppActionsContext = createContext<AppActions | null>(null)

/** Provided once by MainScreen, around the whole app (the employee card included). */
export function AppActionsProvider({ actions, children }: { actions: AppActions; children: ReactNode }) {
  return <AppActionsContext.Provider value={actions}>{children}</AppActionsContext.Provider>
}

/** The app's actions for the screen on view; a screen drawn outside MainScreen has none, which is a mistake. */
export function useAppActions(): AppActions {
  const actions = useContext(AppActionsContext)
  if (!actions) throw new Error('useAppActions is used outside MainScreen')
  return actions
}
