import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { closeTopLayer, useLayer } from '../../nav'
import { registerOverlayRoot } from '../../nav/overlayRoots'
import { DateInput } from './DateInput'
import { dateInBounds, formatDate, PERIOD_LABELS, PERIOD_PRESETS, periodBounds, presetPeriod, type PeriodValue } from './period'
import './period.css'
export type { PeriodValue } from './period'
export interface PeriodControlProps {
  value: PeriodValue
  onChange: (value: PeriodValue) => void
  label?: string
  disabled?: boolean
  description?: string
  groupPresets?: boolean
  today?: string
}
export function PeriodControl({ value, onChange, label = 'Период', disabled = false, description, groupPresets = false, today = new Date().toISOString().slice(0, 10) }: PeriodControlProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [fromValid, setFromValid] = useState(true)
  const [toValid, setToValid] = useState(true)
  const [resetKey, setResetKey] = useState(0)
  const title = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const close = () => { setOpen(false); trigger.current?.focus() }
  useLayer(open, close)
  useEffect(() => {
    if (!open || !dialog.current) return
    dialog.current.showModal()
    return registerOverlayRoot(dialog.current)
  }, [open])
  const presetGroups = groupPresets ? [
    { label: 'Последние дни', presets: ['last7', 'last30'] as const },
    { label: 'Календарные периоды', presets: ['week', 'month', 'year'] as const },
    { label: 'Другие периоды', presets: ['custom', 'all'] as const },
  ] : [{ label: '', presets: PERIOD_PRESETS }]
  const bounds = periodBounds(draft, today)
  const valid = fromValid && toValid && dateInBounds(bounds.from, '', bounds.to) && dateInBounds(bounds.to, bounds.from) && (draft.preset !== 'custom' || (!!bounds.from && !!bounds.to))
  const caption = value.preset === 'custom' ? `${formatDate(value.from) || '…'} — ${formatDate(value.to) || '…'}` : PERIOD_LABELS[value.preset]
  return <>
    <button ref={trigger} type="button" className="chip period-trigger" aria-label={`${label}: ${caption}`} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} onClick={() => { setDraft({ ...value, ...periodBounds(value, today) }); setFromValid(true); setToValid(true); setOpen(true) }}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M7 2v6M17 2v6"/></svg>
      {caption}
      <span className="period-caret" aria-hidden="true">⌄</span>
    </button>
    {open && createPortal(<dialog ref={dialog} className="navigation-sheet-dialog" aria-label={label} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (event.target === event.currentTarget) closeTopLayer() }} onClose={event => event.stopPropagation()} onClick={event => { if (event.target === event.currentTarget) { event.stopPropagation(); closeTopLayer() } }}>
      <section className="navigation-sheet period-sheet" aria-labelledby={title}>
        <header className="navigation-sheet-head"><h2 id={title}>{label}</h2><button type="button" aria-label="Закрыть период" onClick={() => closeTopLayer()}>×</button></header>
        <div className="navigation-sheet-body">
          {description && <p className="muted period-description">{description}</p>}
          <div className={groupPresets ? 'period-preset-groups' : 'period-presets'}>{presetGroups.map(({ label: groupLabel, presets }) => <div key={groupLabel} className="period-preset-group" role={groupLabel ? 'group' : undefined} aria-label={groupLabel || undefined}>{presets.map(preset => <button key={preset} type="button" className={`chip${draft.preset === preset ? ' is-active' : ''}`} aria-pressed={draft.preset === preset} onClick={() => { setDraft(preset === 'custom' ? { ...draft, preset } : presetPeriod(preset, today)); setResetKey(key => key + 1); setFromValid(true); setToValid(true) }}>{PERIOD_LABELS[preset]}</button>)}</div>)}</div>
          <div className="period-date-row">
            <DateInput resetKey={resetKey} label="Дата с" value={bounds.from} max={bounds.to} onValidityChange={setFromValid} onChange={from => setDraft({ preset: 'custom', from, to: bounds.to })} />
            <DateInput resetKey={resetKey} label="Дата по" value={bounds.to} min={bounds.from} onValidityChange={setToValid} onChange={to => setDraft({ preset: 'custom', from: bounds.from, to })} />
          </div>
          <p className="period-bound-note">Границы включены в период.</p>
        </div>
        <footer className="navigation-sheet-footer"><button type="button" className="btn btn-secondary" onClick={close}>Отмена</button><button type="button" className="btn btn-primary" disabled={!valid} onClick={() => { onChange({ ...draft, ...bounds }); close() }}>Применить</button></footer>
      </section>
    </dialog>, document.body)}
  </>
}
export default PeriodControl
