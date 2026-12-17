import type { DepartmentDivisions, DepartmentDivisionsPreviewDto, DivisionDependenciesDto, DivisionDto, DivisionInput, HeadAssignmentsInput, HeadsPreviewDto, OfficeStructureInput, UpdateDivisionInput } from '@task-manager/shared/model'
import { request } from '../api/http'
import { DEMO } from '../api'
import { demoStructureApi } from './demo'

const segment = encodeURIComponent
const realStructureApi = {
  divisions: () => request<DivisionDto[]>('GET', '/divisions'),
  createDivision: (input: DivisionInput) => request<DivisionDto>('POST', '/divisions', input),
  updateDivision: (id: string, input: UpdateDivisionInput) => request<DivisionDto>('PATCH', `/divisions/${segment(id)}`, input),
  dependencies: (id: string) => request<DivisionDependenciesDto>('GET', `/divisions/${segment(id)}/dependencies`),
  deleteDivision: (id: string) => request<void>('DELETE', `/divisions/${segment(id)}`),
  archiveDivision: (id: string, archived: boolean) => request<{ division: DivisionDto; dependencies: DivisionDependenciesDto }>('POST', `/divisions/${segment(id)}/archive`, { archived }),
  office: (id: string, input: OfficeStructureInput) => request<void>('PUT', `/offices/${segment(id)}/structure`, input),
  previewScope: (id: string, placement: DepartmentDivisions) => request<DepartmentDivisionsPreviewDto>('POST', `/units/${segment(id)}/divisions/preview`, placement),
  confirmScope: (id: string, placement: DepartmentDivisions, previewToken: string) => request<void>('PUT', `/units/${segment(id)}/divisions`, { placement, previewToken }),
  previewHeads: (plan: HeadAssignmentsInput) => request<HeadsPreviewDto>('POST', '/admin/structure/heads/preview', plan),
  confirmHeads: (plan: HeadAssignmentsInput, previewToken: string) => request<void>('POST', '/admin/structure/heads/confirm', { plan, previewToken }),
}
export const structureApi: typeof realStructureApi = DEMO ? demoStructureApi : realStructureApi
