import { describe, expect, it } from 'vitest'
import { departmentIcon, type IconName } from './icons'

describe('departmentIcon', () => {
  const cases: [IconName, string[]][] = [
    ['headset', ['Поддержка', 'Служба поддержки', 'Отдел поддержки', 'СЛУЖБА ПОДДЕРЖКИ']],
    ['key', ['Дизайн', 'ДИЗАЙН', 'Отдел дизайна', 'студия дизайна']],
    ['document', ['Закупки', 'Отдел закупок']],
    ['wrench', ['Технический отдел', 'Сервис', 'Ремонт', 'Склад', 'ТЕХНИЧЕСКИЙ ОТДЕЛ']],
    ['megaphone', ['Маркетинг', 'Реклама', 'Отдел рекламы']],
    ['laptop', ['ИТ', 'IT', 'it', 'ит', 'ИТ-отдел', 'Отдел ИТ']],
    ['calculator', ['Бухгалтерия', 'Финансы', 'Финансовый отдел']],
    ['people', ['HR', 'hr', 'HR-отдел', 'Кадры', 'Отдел кадров', 'Персонал']],
    ['briefcase', ['Операционное управление', 'Управление', 'Операционный отдел']],
    ['building', ['Юристы', 'Охрана', 'Отдел 5', '']],
    ['person', ['Без отдела', 'без отдела', 'БЕЗ ОТДЕЛА', ' Без отдела ']],
  ]

  it.each(cases)('draws %s for the departments named like %j', (icon, names) => {
    for (const name of names) expect(departmentIcon(name), name).toBe(icon)
  })

  it('draws every department of the starter list', () => {
    const starter = ['Дизайн', 'Служба поддержки', 'Закупки', 'Технический отдел', 'Маркетинг', 'ИТ', 'Бухгалтерия', 'HR', 'Операционное управление']
    expect(starter.map(departmentIcon)).toEqual(['key', 'headset', 'document', 'wrench', 'megaphone', 'laptop', 'calculator', 'people', 'briefcase'])
  })

  it('reads the short names as whole words only: «ит» sits in «кредит», «hr» in «Chrome»', () => {
    expect(departmentIcon('Кредитный отдел')).toBe('building')
    expect(departmentIcon('Лаборатория')).toBe('building')
    expect(departmentIcon('Chrome')).toBe('building')
    expect(departmentIcon('Shirt')).toBe('building')
  })

  it('takes the first that fits, in the order of the list', () => {
    expect(departmentIcon('Служба поддержки и дизайн')).toBe('headset')
    expect(departmentIcon('Управление ремонтом')).toBe('wrench')
  })
})
