/** One control per kind of value, shared by every panel. */
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react'
import { ChevronIcon, DragIcon } from './icons.tsx'
import css from './controls.module.css'

/** Label and control on the shared rail: one left edge and one right edge down the whole panel. */
export function Row({ label, htmlFor, children }: { readonly label: string; readonly htmlFor?: string; readonly children: ReactNode }): ReactElement {
  return (
    <div className={css.row}>
      {htmlFor === undefined ? <span className={css.label}>{label}</span> : <label className={css.label} htmlFor={htmlFor}>{label}</label>}
      <div className={css.rail}>{children}</div>
    </div>
  )
}

export function KeyValue({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactElement {
  return <div className={css.keyValue}><dt>{label}</dt><dd>{children}</dd></div>
}

export interface NumberFieldProps {
  readonly label: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly step: number
  readonly decimals: number
  readonly unit?: string
  readonly onChange: (value: number) => void
}

/** Drag sideways to change, or type. */
export function NumberField({ label, value, min, max, step, decimals, unit, onChange }: NumberFieldProps): ReactElement {
  const [draft, setDraft] = useState<string>(), [dragging, setDragging] = useState(false)
  const drag = useRef<{ readonly x: number; readonly value: number; moved: boolean }>(undefined)
  const id = useId(), input = useRef<HTMLInputElement>(null)
  const set = (next: number): void => {
    const bounded = Number(Math.max(min, Math.min(max, next)).toFixed(decimals))
    if (bounded !== value) onChange(bounded)
  }
  const commit = (): void => {
    if (draft !== undefined && draft.trim() !== '' && Number.isFinite(Number(draft))) set(Number(draft))
    setDraft(undefined)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const direction = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0
    if (direction !== 0) { event.preventDefault(); setDraft(undefined); set(value + direction * step * (event.shiftKey ? 10 : 1)) }
    else if (event.key === 'Enter') commit()
    else if (event.key === 'Escape' && draft !== undefined) { event.stopPropagation(); setDraft(undefined) }
  }
  const onPointerDown = (event: PointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || document.activeElement === input.current) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, value, moved: false }
  }
  const onPointerMove = (event: PointerEvent): void => {
    const start = drag.current
    if (start === undefined) return
    const moved = event.clientX - start.x
    if (!start.moved && Math.abs(moved) < 4) return
    start.moved = true
    setDragging(true)
    set(start.value + Math.round(moved / 3) * step * (event.shiftKey ? 0.1 : 1))
  }
  const onPointerEnd = (event: PointerEvent): void => {
    const clicked = drag.current?.moved === false && event.type === 'pointerup'
    drag.current = undefined
    setDragging(false)
    if (clicked) { input.current?.focus(); input.current?.select() }
  }
  return (
    <div className={css.number} data-active={dragging || draft !== undefined || undefined}
      onMouseDown={event => { if (document.activeElement !== input.current) event.preventDefault() }} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}>
      <span className={css.grip}><DragIcon size={14} /></span>
      <input
        ref={input} id={id} aria-label={label} role="spinbutton" aria-valuenow={value} aria-valuemin={min} aria-valuemax={max} inputMode="decimal" autoComplete="off"
        value={draft ?? value.toFixed(decimals)} onChange={event => { setDraft(event.target.value) }} onBlur={commit} onKeyDown={onKeyDown}
      />
      <span className={css.unit}>{unit}</span>
    </div>
  )
}

export function Switch({ id, label, checked, onChange }: { readonly id?: string; readonly label: string; readonly checked: boolean; readonly onChange: (checked: boolean) => void }): ReactElement {
  return <button type="button" id={id} className={css.switch} role="switch" aria-checked={checked} aria-label={label} onClick={() => { onChange(!checked) }}><span /></button>
}

export interface Option<T extends string> { readonly value: T; readonly label: string }

/** Two to four short choices. Native radios, so arrow keys and screen readers work as usual. */
export function Segmented<T extends string>({ label, options, value, onChange }: { readonly label: string; readonly options: readonly Option<T>[]; readonly value: T; readonly onChange: (value: T) => void }): ReactElement {
  const name = useId()
  return (
    <div className={css.segmented} role="radiogroup" aria-label={label}>
      {options.map(option => (
        <label key={option.value}>
          <input type="radio" name={name} checked={option.value === value} onChange={() => { onChange(option.value) }} />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  )
}

export function Select({ id, label, value, options, onChange }: { readonly id?: string; readonly label: string; readonly value: string; readonly options: readonly Option<string>[]; readonly onChange: (value: string) => void }): ReactElement {
  return (
    <span className={css.select}>
      <select id={id} aria-label={label} value={value} onChange={event => { onChange(event.target.value) }}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <ChevronIcon size={16} />
    </span>
  )
}

export function IconButton({ label, pressed, disabled, onClick, children, className }: { readonly label: string; readonly pressed?: boolean; readonly disabled?: boolean; readonly onClick: () => void; readonly children: ReactNode; readonly className?: string | undefined }): ReactElement {
  return <button type="button" className={`${css.icon} ${className ?? ''}`} title={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</button>
}
