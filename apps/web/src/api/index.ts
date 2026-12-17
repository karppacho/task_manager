import type { TaskArchivePage, TaskArchiveQuery, TaskHistoryPage, TaskHistoryQuery, TasksResponse, WorkspaceDto } from '@task-manager/shared/model'
import { mockApi } from './mock'
import { serverApi } from './server'

/** GitHub Pages build: mock data, no login, actions shown but not saved. */
export const DEMO = import.meta.env.VITE_DEMO === '1'

/** What both the demo and the real app read; the rest of the routes live on serverApi. */
export interface TaskApi {
  loadWorkspace(): Promise<WorkspaceDto>
  /** Tasks the list has not got («Долг» 16): the visible ones of these ids, each with its family. */
  tasksByIds(ids: string[]): Promise<TasksResponse>
  /** A page of done top-level tasks past the window of the list; `before` is the previous page's `next` or `doneSince`. */
  archive(query: Partial<TaskArchiveQuery>): Promise<TaskArchivePage>
  history(query: Partial<TaskHistoryQuery>, signal?: AbortSignal): Promise<TaskHistoryPage>
}

export const api: TaskApi = DEMO ? mockApi : serverApi
export { serverApi }
