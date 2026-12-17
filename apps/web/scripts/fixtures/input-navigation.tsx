import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { UserDto } from '@task-manager/shared/model'
import { ChecklistEditor } from '../../src/components/ChecklistEditor'
import { PeoplePicker } from '../../src/components/PeoplePicker'
import { Sidebar } from '../../src/components/Sidebar'
import { Sheet } from '../../src/components/ui'
import { useBackNavigation, useLayer } from '../../src/nav'

const person = { id: 'u1', firstName: 'Иван', lastName: 'Петров' } as UserDto
const fixture = window as typeof window & { finishState: unknown; finishEvents: unknown[]; resetFinish: () => void }
fixture.finishEvents = []
document.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement
  setTimeout(() => fixture.finishEvents.push({ key: event.key, keyCode: event.keyCode, isComposing: event.isComposing,
    prevented: event.defaultPrevented, input: target.getAttribute('aria-label') ?? target.id }), 0)
}, true)

function App() {
  const [revision, setRevision] = useState(0)
  fixture.resetFinish = () => setRevision((n) => n + 1)
  return <Inputs key={revision} />
}

function Inputs() {
  const [items, setItems] = useState<string[]>([])
  const [pending, setPending] = useState('')
  const [selected, setSelected] = useState('')
  const [many, setMany] = useState<string[]>([])
  const [submits, setSubmits] = useState(0)
  const [menu, setMenu] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [nested, setNested] = useState(false)
  const closeMenu = useCallback(() => setMenu(false), [])
  const openMenu = useCallback(() => setMenu(true), [])
  useLayer(menu, closeMenu)
  useBackNavigation(openMenu, () => {})
  useEffect(() => { fixture.finishState = { items, pending, selected, many, submits, menu, sheet, nested } })

  const submit = (event: React.FormEvent) => { event.preventDefault(); setSubmits((n) => n + 1) }
  return <>
    <style>{`body { font: 16px sans-serif; } form { margin-bottom: 20px; } input,textarea { display:block; font:inherit; }
      .picker-list { margin:0; } .sidebar { display:none; } .sidebar.is-open { display:block; }
      .mobile-bar,.sidebar-backdrop { display:none; } dialog { max-width:80vw; }`}</style>
    <form id="checklist-form" onSubmit={submit}>
      <ChecklistEditor items={items} pending={pending} onChange={(next, text) => { setItems(next); setPending(text) }} />
      <button type="submit">Создать задачу</button>
    </form>
    <form id="single-form" onSubmit={submit}>
      <PeoplePicker mode="single" label="Ответственный" options={[person]} value={selected} onChange={setSelected} />
      <button type="submit">Сохранить ответственного</button>
    </form>
    <form id="multi-form" onSubmit={submit}>
      <PeoplePicker mode="multi" label="Участники" options={[person]} value={many} onChange={setMany} />
      <button type="submit">Создать группу</button>
    </form>
    <form onSubmit={submit}><textarea id="textarea" /><button type="submit">Отправить</button></form>
    <button id="open-sheet" onClick={() => setSheet(true)}>Карточка</button>
    {sheet && <Sheet title="Карточка" onClose={() => setSheet(false)}>
      <input id="file" type="file" />
      <button id="open-nested" onClick={() => setNested(true)}>Верхнее окно</button>
      {nested && <Sheet title="Верхнее окно" onClose={() => setNested(false)}>Верхнее окно</Sheet>}
    </Sheet>}
    <Sidebar section="tasks" onSection={() => {}} units={[]} activeUnitId={null} onSelectUnit={() => {}}
      taskCount={0} chatUnread={0} chatsUnread={0} me={null} onLogout={() => {}} onLogoutAll={() => {}}
      menuOpen={menu} onMenuOpen={setMenu} showPulse={false} showAdmin={false} />
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
