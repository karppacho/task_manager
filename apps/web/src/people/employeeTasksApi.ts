import { EmployeeTasksReadInput, type EmployeeTasksReadResponse } from '@task-manager/shared/model'
import { ApiRequestError, request } from '../api/http'
import { contentGeneration, contentReady } from '../personalData'
import { isCurrentSession, sessionRevision } from '../pwa/session'

/** This POST is a protected content read, unlike the mutations handled by the shared transport. */
export async function readEmployeeTasks(input: Partial<EmployeeTasksReadInput> = {}, signal?: AbortSignal): Promise<EmployeeTasksReadResponse> {
  const body = EmployeeTasksReadInput.parse(input)
  const generation = contentGeneration()
  const revision = sessionRevision()
  const current = () => {
    if (signal?.aborted) throw new DOMException('Запрос отменён.', 'AbortError')
    if (!isCurrentSession(revision)) throw new ApiRequestError(401, { error: 'unauthorized' })
    if (generation !== contentGeneration()) throw new ApiRequestError(409, { error: 'conflict', message: 'Данные обновились. Повторите запрос.' })
  }
  await contentReady()
  current()
  try {
    const result = await request<EmployeeTasksReadResponse>('POST', '/employee-tasks/read', body, { signal })
    current()
    return result
  } catch (error) {
    current()
    throw error
  }
}
