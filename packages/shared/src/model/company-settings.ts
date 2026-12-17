import { z } from 'zod'

/** The company's display name is independent of product branding and organization identifiers. */
export const CompanyDisplayName = z.string()
  .refine(name => !/[\u0000-\u001f\u007f]/.test(name), 'В названии есть недопустимые символы')
  .trim().min(1, 'Укажите название компании')
  .max(160, 'Название компании — не длиннее 160 символов')
  .refine(name => name.replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '').length > 0, 'Укажите название компании')

export const UpdateCompanySettingsInput = z.strictObject({ displayName: CompanyDisplayName })
export type UpdateCompanySettingsInput = z.infer<typeof UpdateCompanySettingsInput>

/** GET/PATCH /api/company-settings. Any signed-in user reads; only the actual owner or administrator edits. */
export interface CompanySettingsDto { displayName: string }
