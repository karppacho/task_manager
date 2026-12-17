import { isValidElement, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DivisionDto, UserDto } from '@task-manager/shared/model'
import { ChecklistEditor } from './ChecklistEditor'
import { PeoplePicker, type PeoplePickerProps } from './PeoplePicker'
import { TaskDivisionSelect } from '../structure/TaskDivisionSelect'

// Exercise the actual input handlers without a DOM dependency. Effects (history, outside-click,
// scrolling) are unrelated to the keyboard contract and stay out of this small hook harness.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.values)) hooks.values[index] = initial
    return [hooks.values[index], (next: unknown) => {
      hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next
    }]
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useId: () => 'picker',
  useEffect: () => {},
}))
vi.mock('../nav', () => ({ useLayer: () => {} }))
vi.mock('./personBadges', async (original) => ({
  ...(await original<typeof import('./personBadges')>()),
  useRefreshWorkloads: () => () => {},
}))

interface InputProps {
  children?: ReactNode
  onFocus?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}

function inputOf(node: ReactNode): InputProps {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findInput(child)
      if (found) return found
    }
  } else {
    const found = findInput(node)
    if (found) return found
  }
  throw new Error('Input not found')
}

function findInput(node: ReactNode): InputProps | null {
  if (!isValidElement<InputProps>(node)) return null
  if (node.type === 'input') return node.props
  const children = node.props.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findInput(child)
    if (found) return found
  }
  return null
}

function key(key = 'Enter', isComposing = false, keyCode = 13) {
  return {
    key,
    nativeEvent: { isComposing, keyCode },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as KeyboardEvent<HTMLInputElement> & { preventDefault: ReturnType<typeof vi.fn>; stopPropagation: ReturnType<typeof vi.fn> }
}

const person = { id: 'u1', firstName: 'Иван', lastName: 'Петров' } as UserDto

function picker(props: Partial<PeoplePickerProps> = {}) {
  const onChange = vi.fn()
  const all = { mode: 'single', label: 'Ответственный', options: [person], value: '', onChange, ...props } as PeoplePickerProps
  const render = () => {
    hooks.cursor = 0
    return PeoplePicker(all) as ReactElement
  }
  inputOf(render()).onFocus!()
  return { onChange, input: () => inputOf(render()) }
}

beforeEach(() => {
  hooks.values = []
  hooks.cursor = 0
})

describe('checklist Enter', () => {
  it.each([false, true])('adds the item and consumes Enter/13, composing=%s', (composing) => {
    const onChange = vi.fn()
    const input = inputOf(ChecklistEditor({ items: ['Первый'], pending: '  Второй ', onChange }))
    const event = key('Enter', composing)
    input.onKeyDown!(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['Первый', 'Второй'], '')
  })

  it.each([false, true])('consumes IME Enter/229 without adding an unfinished item, composing=%s', (composing) => {
    const onChange = vi.fn()
    const input = inputOf(ChecklistEditor({ items: [], pending: '未確定', onChange }))
    const event = key('Enter', composing, 229)
    input.onKeyDown!(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not consume ordinary typing, and never submits an empty or full checklist', () => {
    const onChange = vi.fn()
    const empty = inputOf(ChecklistEditor({ items: [], pending: '', onChange }))
    const typing = key('a', true, 229)
    empty.onKeyDown!(typing)
    expect(typing.preventDefault).not.toHaveBeenCalled()
    const enter = key()
    empty.onKeyDown!(enter)
    expect(enter.preventDefault).toHaveBeenCalledOnce()
    const full = inputOf(ChecklistEditor({ items: Array(50).fill('Пункт'), pending: 'Лишний', onChange }))
    full.onKeyDown!(key())
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('people Enter', () => {
  it.each([false, true])('selects a person and consumes Enter/13, composing=%s', (composing) => {
    const { input, onChange } = picker()
    expect(input()).toMatchObject({ role: 'combobox', 'aria-expanded': true, 'aria-activedescendant': 'picker-opt-u1' })
    const event = key('Enter', composing)
    input().onKeyDown!(event)
    expect(input()).toMatchObject({ 'aria-expanded': false, 'aria-activedescendant': undefined })
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(onChange).toHaveBeenCalledExactlyOnceWith('u1')
  })

  it('preserves multiple selection', () => {
    const { input, onChange } = picker({ mode: 'multi', value: ['u2'] })
    input().onKeyDown!(key('Enter', true))
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['u2', 'u1'])
  })

  it.each([false, true])('consumes IME Enter/229 without selecting, composing=%s', (composing) => {
    const { input, onChange } = picker()
    const event = key('Enter', composing, 229)
    input().onKeyDown!(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('consumes Enter with no match or with the list closed', () => {
    const { input, onChange } = picker({ options: [] })
    const event = key('Enter', true)
    input().onKeyDown!(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
    input().onKeyDown!(key('Escape'))
    const closed = key()
    input().onKeyDown!(closed)
    expect(closed.preventDefault).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('leaves IME arrows and deletion alone', () => {
    const { input, onChange } = picker({ mode: 'multi', value: ['u2'] })
    for (const name of ['ArrowDown', 'ArrowUp', 'Backspace']) {
      const event = key(name, true, 229)
      input().onKeyDown!(event)
      expect(event.preventDefault).not.toHaveBeenCalled()
    }
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('single task division popup keyboard', () => {
  function picker() {
    const onChange = vi.fn()
    const divisions = [{ id: 'projectA', name: 'Проект Альфа' }, { id: 'projectB', name: 'Проект Бета' }, { id: 'old', name: 'Archived', archivedAt: '2026-11-09' }] as DivisionDto[]
    const render = () => {
      hooks.cursor = 0
      const node = TaskDivisionSelect({ divisions, value: 'projectB', onChange })
      return (node.props.children as ReactNode[]).find(child => isValidElement(child) && child.type === 'button') as ReactElement<{
        'aria-expanded': boolean
        'aria-activedescendant'?: string
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
      }>
    }
    const press = (name: string) => {
      const event = key(name) as unknown as KeyboardEvent<HTMLButtonElement>
      render().props.onKeyDown(event)
      return event
    }
    return { render, press, onChange }
  }

  it('opens at the current choice and selects only on confirmation; Home/End exclude archived options', () => {
    const { render, press, onChange } = picker()
    expect(render().props['aria-expanded']).toBe(false)
    press('ArrowDown')
    expect(render().props['aria-expanded']).toBe(true)
    expect(render().props['aria-activedescendant']).toBe('picker-divisions-2')
    press('End')
    expect(render().props['aria-activedescendant']).toBe('picker-divisions-4')
    expect(onChange).not.toHaveBeenCalled()
    press('Enter')
    expect(onChange).toHaveBeenCalledExactlyOnceWith('unspecified')
    expect(render().props['aria-expanded']).toBe(false)
    press('Home')
    press(' ')
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('cancels with Escape/Tab and uses label typing without changing the chosen value', () => {
    const { render, press, onChange } = picker()
    press(' ')
    const escape = press('Escape')
    expect(escape.preventDefault).toHaveBeenCalledOnce()
    expect(escape.stopPropagation).toHaveBeenCalledOnce()
    expect(render().props['aria-expanded']).toBe(false)
    press('О')
    expect(render().props['aria-activedescendant']).toBe('picker-divisions-3')
    press('Tab')
    expect(render().props['aria-expanded']).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })
})
