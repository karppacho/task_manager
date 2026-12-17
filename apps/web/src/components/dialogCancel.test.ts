import type { ComponentProps, ReactElement, SyntheticEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserDto } from '@task-manager/shared/model'
import type { Lookup, TaskView } from '../workspace'
import { Sheet } from './ui'
import { TaskPanel } from './TaskPanel'
import { TaskCardDialog } from './TaskCardDialog'

const closeTop = vi.hoisted(() => vi.fn(() => true))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: () => ({ current: null }),
  useEffect: () => {},
  useState: (initial: unknown) => [initial, vi.fn()],
}))
vi.mock('../nav', () => ({ useLayer: () => {}, closeTopLayer: closeTop }))

type Dialog = ReactElement<{ onCancel: (event: SyntheticEvent<HTMLDialogElement>) => void }>

function cancel(bubbled: boolean) {
  const dialog = {}
  return {
    target: bubbled ? {} : dialog,
    currentTarget: dialog,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as SyntheticEvent<HTMLDialogElement> & { preventDefault: ReturnType<typeof vi.fn>; stopPropagation: ReturnType<typeof vi.fn> }
}

beforeEach(() => closeTop.mockClear())

const dialogs: [string, () => Dialog][] = [
  ['Sheet', () => Sheet({ title: 'Сотрудник', onClose: vi.fn(), children: null }) as Dialog],
  ['TaskCardDialog', () => TaskCardDialog({ title: 'Результат', onClose: vi.fn(), children: null }) as Dialog],
]

describe.each(dialogs)('Cancel dialog actions in %s', (_name, render) => {
  it('keeps the card and its layers when the file picker emits a bubbling cancel', () => {
    const event = cancel(true)
    render().props.onCancel(event)
    expect(closeTop).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
  })

  it('closes one top layer for the dialog’s own Escape/Back cancel', () => {
    const event = cancel(false)
    render().props.onCancel(event)
    expect(closeTop).toHaveBeenCalledOnce()
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
  })
})

describe('pending result dialog', () => {
  it('renders both parent and child cards as nonmodal pages, with modal forms owning cancel', () => {
    for (const parentId of [null, 'parent']) {
      const panel = TaskPanel({ view: { task: { id: 't1', parentId } } as TaskView, viewer: {} as UserDto, lookup: { subtasksByParent: new Map(), tasks: new Map() } as Lookup, onClose: vi.fn(), onChanged: vi.fn(), onOpenTask: vi.fn() })
      expect((panel.type as (props: unknown) => ReactElement)(panel.props).type).toBe('section')
    }
  })
  it('keeps the visible modal and its error surface during pending submission cancel', () => {
    const close = vi.fn()
    const dialog = TaskCardDialog({ title: 'Результат', closeDisabled: true, onClose: close, children: null }) as Dialog
    const event = cancel(false)
    dialog.props.onCancel(event)
    expect(closeTop).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })
})

describe('task dialog outside gestures', () => {
  function setup(closeDisabled = false) {
    const close = vi.fn()
    const rendered = TaskCardDialog({ title: 'Перенос срока', onClose: close, closeDisabled, children: null }) as ReactElement<ComponentProps<'dialog'>>
    const element = { getBoundingClientRect: () => ({ left: 20, right: 380, top: 200, bottom: 600 }) }
    const event = (x: number, y: number, target: unknown = element) => ({ target, currentTarget: element, clientX: x, clientY: y, button: 0, pointerId: 1, preventDefault: vi.fn(), stopPropagation: vi.fn() })
    const pointer = (kind: 'onPointerDown' | 'onPointerUp' | 'onPointerCancel', value: ReturnType<typeof event>) => rendered.props[kind]?.(value as never)
    const click = (value: ReturnType<typeof event>) => rendered.props.onClick?.(value as never)
    return { close, event, pointer, click }
  }

  it('closes only for a completed outside press and isolates it from the parent sheet', () => {
    const s = setup(), down = s.event(8, 250), up = s.event(8, 250), click = s.event(8, 250)
    s.pointer('onPointerDown', down); s.pointer('onPointerUp', up); s.click(click)
    expect(s.close).toHaveBeenCalledOnce()
    for (const event of [down, up, click]) expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(click.preventDefault).toHaveBeenCalledOnce()
  })

  it.each([
    ['inside to outside', [100, 250], [8, 250]],
    ['outside to inside', [8, 250], [100, 250]],
    ['dialog padding', [24, 204], [24, 204]],
  ] as const)('keeps the dialog after %s', (_label, down, up) => {
    const s = setup()
    s.pointer('onPointerDown', s.event(down[0], down[1])); s.pointer('onPointerUp', s.event(up[0], up[1])); s.click(s.event(up[0], up[1]))
    expect(s.close).not.toHaveBeenCalled()
  })

  it('keeps textarea gestures and cancels interrupted outside gestures', () => {
    const s = setup(), textarea = {}
    s.pointer('onPointerDown', s.event(100, 400, textarea)); s.pointer('onPointerUp', s.event(100, 400, textarea)); s.click(s.event(100, 400, textarea))
    s.pointer('onPointerDown', s.event(8, 250)); s.pointer('onPointerCancel', s.event(8, 250)); s.pointer('onPointerUp', s.event(8, 250)); s.click(s.event(8, 250))
    expect(s.close).not.toHaveBeenCalled()
  })

  it('keeps a pending submission open even for a completed outside tap', () => {
    const s = setup(true)
    s.pointer('onPointerDown', s.event(8, 250)); s.pointer('onPointerUp', s.event(8, 250)); s.click(s.event(8, 250))
    expect(s.close).not.toHaveBeenCalled()
  })
})
