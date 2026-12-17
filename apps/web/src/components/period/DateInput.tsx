import { useEffect, useId, useRef, useState } from 'react'
import { closeTopLayer, useLayer } from '../../nav'
import { dateInBounds, formatDate, isIsoDate, parseDate } from './period'
import './period.css'

export interface DateInputProps {
  value: string
  onChange: (value: string) => void
  label?: string
  min?: string
  max?: string
  disabled?: boolean
  onValidityChange?: (valid: boolean) => void
  resetKey?: number
}
export function DateInput({ value, onChange, label = 'Дата', min = '', max = '', disabled = false, onValidityChange, resetKey }: DateInputProps) {
  const [draft, setDraft] = useState(() => formatDate(value))
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState(() => (value || new Date().toISOString().slice(0, 10)).slice(0, 7))
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const pending = useRef<{ text: string; iso: string } | null>(null)
  const onChangeRef = useRef(onChange)
  const id = useId()
  const parsed = parseDate(draft, value)
  const valid = parsed !== null && dateInBounds(parsed, min, max)
  useEffect(() => { onChangeRef.current = onChange }, [onChange])
  useEffect(() => {
    pending.current = null
    setDraft(formatDate(value))
  }, [value, resetKey])
  useEffect(() => {
    const next = pending.current
    if (!next || disabled || next.text !== draft || !dateInBounds(next.iso, min, max)) return
    // Consume before notifying: an inline parent callback or its rerender must not replay this edit.
    pending.current = null
    if (next.iso !== value) onChangeRef.current(next.iso)
  }, [draft, min, max, value, resetKey, disabled])
  useEffect(() => onValidityChange?.(valid), [valid, onValidityChange])
  useLayer(open, () => { setOpen(false); trigger.current?.focus() })
  useEffect(() => {
    if (!open) return
    const dismiss = (event: MouseEvent) => {
      if (root.current?.contains(event.target as Node)) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('click', dismiss, true)
    return () => document.removeEventListener('click', dismiss, true)
  }, [open])
  const first = new Date(`${month}-01T12:00:00Z`)
  const offset = (first.getUTCDay() + 6) % 7
  const days = new Date(first.getUTCFullYear(), first.getUTCMonth() + 1, 0).getDate()
  const moveMonth = (delta: number) => {
    const date = new Date(`${month}-01T12:00:00Z`)
    date.setUTCMonth(date.getUTCMonth() + delta)
    const next = date.toISOString().slice(0, 7)
    if (next >= '1900-01' && next <= '2099-12') setMonth(next)
  }
  return <div className="period-date-field" ref={root} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeTopLayer() }
  }}>
    <label htmlFor={id} className="field-label">{label}</label>
    <div className={`period-date-input${!valid ? ' is-invalid' : ''}`}>
      <input id={id} type="text" inputMode="numeric" autoComplete="off" placeholder="дд/мм/гг" value={draft} disabled={disabled}
        aria-invalid={!valid} aria-describedby={!valid ? `${id}-error` : undefined} onChange={event => {
          const text = event.target.value
          setDraft(text)
          const next = parseDate(text, value)
          pending.current = null
          if (next !== null) {
            if (dateInBounds(next, min, max)) onChange(next)
            else pending.current = { text, iso: next }
          }
        }} />
      <button ref={trigger} type="button" disabled={disabled} aria-label={`Календарь: ${label}`} aria-expanded={open} onClick={() => {
        if (!open) setMonth((isIsoDate(value) ? value : new Date().toISOString().slice(0, 10)).slice(0, 7))
        setOpen(!open)
      }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M7 2v6M17 2v6"/></svg></button>
    </div>
    {!valid && <span id={`${id}-error`} className="period-date-error" role="status">Введите реальную дату в допустимом диапазоне.</span>}
    {open && <div className="period-calendar" role="dialog" aria-label={`Календарь: ${label}`}>
      <div className="period-calendar-head"><button type="button" aria-label="Предыдущий месяц" onClick={() => moveMonth(-1)}>‹</button><strong>{first.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</strong><button type="button" aria-label="Следующий месяц" onClick={() => moveMonth(1)}>›</button></div>
      <div className="period-calendar-grid">
        {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => <span className="period-calendar-weekday" key={day}>{day}</span>)}
        {Array.from({ length: offset }, (_, i) => <span key={`empty${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const date = `${month}-${String(i + 1).padStart(2, '0')}`
          return <button key={date} type="button" disabled={!dateInBounds(date, min, max)} aria-label={formatDate(date)} aria-pressed={date === value} className={date === value ? 'is-selected' : ''} onClick={() => { pending.current = null; setDraft(formatDate(date)); onChange(date); setOpen(false); trigger.current?.focus() }}>{i + 1}</button>
        })}
      </div>
    </div>}
  </div>
}
export default DateInput
