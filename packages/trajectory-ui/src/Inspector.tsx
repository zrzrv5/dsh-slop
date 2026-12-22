import type { AtomView, ClipPlane, Quality, Representation, Topology, TrajectoryHeader, ViewDirection } from '@dsh-slop/workbench-contract'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { IconButton, KeyValue, NumberField, Row, Segmented, Select, Switch } from './controls.tsx'
import { baseName, cellParameters, formatBytes, formatCount } from './format.ts'
import { usePlayer, type Fold } from './hooks.ts'
import { CloseIcon, EyeIcon, EyeOffIcon } from './icons.tsx'
import type { Messages } from './messages.ts'
import { SPEEDS, type TrajectoryPlayer } from './player.ts'
import { QUALITIES, setQuality, useQuality } from './quality.ts'
import { atomWithId, speciesCounts, speciesStyles } from './species.ts'
import type { ViewSettings } from './state.ts'
import controls from './controls.module.css'
import css from './inspector.module.css'

export interface InspectorProps {
  readonly player: TrajectoryPlayer
  readonly header: TrajectoryHeader
  readonly machine: string | undefined
  /** Above zero and changed whenever someone asks for the Data section. */
  readonly dataAsked: number
  readonly topology: Topology
  readonly settings: ViewSettings
  readonly unit: string
  readonly t: Messages
  readonly view: AtomView | undefined
  /** `sheet` below the picture, `docked` beside it. */
  readonly placement: 'sheet' | 'docked'
  /** On a folded screen, the panel takes everything beyond the hinge: this many pixels. */
  readonly fold: Fold | undefined
  readonly extent: number | undefined
  readonly onChange: (settings: ViewSettings) => void
  readonly onLook: (direction: ViewDirection) => void
  readonly onSelect: (atom: number) => void
  readonly onClose: () => void
}

export function Inspector(props: InspectorProps): ReactElement {
  const { t, placement, onClose, fold, extent } = props
  const root = useRef<HTMLElement>(null), [height, setHeight] = useState<number>()
  const drag = useRef<{ readonly y: number; readonly height: number }>(undefined)
  const limit = (value: number): number => {
    const available = root.current?.parentElement?.clientHeight ?? 800
    return Math.max(120, Math.min(available * 0.75, value))
  }
  const onPointerDown = (event: PointerEvent<HTMLElement>): void => {
    if ((event.target as Element).closest('button') !== null || root.current === null) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { y: event.clientY, height: root.current.offsetHeight }
  }
  const onPointerMove = (event: PointerEvent): void => { if (drag.current !== undefined) setHeight(limit(drag.current.height + drag.current.y - event.clientY)) }
  const onPointerEnd = (event: PointerEvent): void => {
    const start = drag.current
    drag.current = undefined
    if (start !== undefined && start.height + start.y - event.clientY < 110) onClose()
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose() }
  }
  const sheet = placement === 'sheet', gap = fold === undefined ? 0 : fold.end - fold.start
  const style = fold !== undefined && extent !== undefined ? (sheet ? { height: height ?? extent, marginTop: gap } : { width: extent, marginLeft: gap }) : sheet && height !== undefined ? { height } : undefined
  return (
    <aside ref={root} className={css.inspector} data-placement={placement} style={style} aria-label={t.controls} onKeyDown={onKeyDown}>
      <header {...(sheet ? { onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd } : {})}>
        {sheet && <span className={css.handle} aria-hidden="true" />}
        <h2>{t.controls}</h2>
        <IconButton label={t.close} onClick={onClose}><CloseIcon size={16} /></IconButton>
      </header>
      <div className={css.body}>
        <SpeciesSection {...props} />
        <DisplaySection {...props} />
        <SliceSection {...props} />
        <ViewSection {...props} />
        <PlaybackSection {...props} />
        <DataSection {...props} />
      </div>
    </aside>
  )
}

function SpeciesSection({ topology, settings, t, onChange }: InspectorProps): ReactElement {
  const styles = speciesStyles(topology, settings), counts = speciesCounts(topology)
  const toggle = (label: string): void => {
    onChange({ ...settings, hidden: settings.hidden.includes(label) ? settings.hidden.filter(hidden => hidden !== label) : [...settings.hidden, label] })
  }
  return (
    <section>
      <h3>{t.species}{settings.hidden.length > 0 && <button type="button" onClick={() => { onChange({ ...settings, hidden: [] }) }}>{t.showAll}</button>}</h3>
      <ul className={css.species}>
        {topology.species.map((species, index) => {
          const { color, visible } = styles[index]!
          return (
            <li key={species.label} data-hidden={!visible || undefined}>
              <input type="color" aria-label={t.colorOf(species.label)} title={t.colorOf(species.label)} value={color} onChange={event => { onChange({ ...settings, colors: { ...settings.colors, [species.label]: event.target.value } }) }} />
              <span className={css.symbol}>{species.label}</span>
              <span className={css.count}>{formatCount(counts[index]!)}</span>
              <button type="button" className={controls.icon} role="switch" aria-checked={visible} aria-label={t.showSpecies(species.label)} title={t.showSpecies(species.label)} onClick={() => { toggle(species.label) }}>
                {visible ? <EyeIcon size={16} /> : <EyeOffIcon size={16} />}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function DisplaySection({ settings, t, onChange }: InspectorProps): ReactElement {
  const id = useId(), quality = useQuality(), styles: Representation[] = ['spheres', 'ball-and-stick', 'points']
  return (
    <section>
      <h3>{t.display}</h3>
      <Row label={t.representation} htmlFor={`${id}style`}>
        <Select id={`${id}style`} label={t.representation} value={settings.representation} options={styles.map(value => ({ value, label: t.representations[value] }))} onChange={value => { onChange({ ...settings, representation: value as Representation }) }} />
      </Row>
      <Row label={t.quality} htmlFor={`${id}quality`}>
        <Select id={`${id}quality`} label={t.quality} value={quality} options={QUALITIES.map(value => ({ value, label: t.qualities[value] }))} onChange={value => { setQuality(value as Quality) }} />
      </Row>
      <Row label={t.size}><NumberField label={t.size} value={settings.radiusScale} min={0.1} max={3} step={0.05} decimals={2} unit="×" onChange={radiusScale => { onChange({ ...settings, radiusScale }) }} /></Row>
      <Row label={t.cell}><Switch label={t.cell} checked={settings.showCell} onChange={showCell => { onChange({ ...settings, showCell }) }} /></Row>
      <Row label={t.wrap}><Switch label={t.wrap} checked={settings.wrap} onChange={wrap => { onChange({ ...settings, wrap }) }} /></Row>
    </section>
  )
}

function SliceSection({ settings, t, onChange }: InspectorProps): ReactElement {
  const { clip } = settings
  // Kept while the slice is off, so turning it on again returns to the same one.
  const [last, setLast] = useState<ClipPlane>(clip ?? { axis: 'c', min: 0, max: 0.5 })
  const set = (patch: Partial<ClipPlane>): void => {
    const next = { ...(clip ?? last), ...patch }
    setLast(next)
    onChange({ ...settings, clip: next })
  }
  return (
    <section>
      <h3>{t.slice}</h3>
      <Row label={t.sliceOn}><Switch label={t.sliceOn} checked={clip !== null} onChange={on => { if (on) set({}); else onChange({ ...settings, clip: null }) }} /></Row>
      {clip !== null && (
        <>
          <Row label={t.axis}><Segmented label={t.axis} options={(['a', 'b', 'c'] as const).map(value => ({ value, label: value }))} value={clip.axis} onChange={axis => { set({ axis }) }} /></Row>
          <Row label={t.from}><NumberField label={t.from} value={Math.round(clip.min * 100)} min={0} max={Math.round(clip.max * 100)} step={1} decimals={0} unit="%" onChange={value => { set({ min: value / 100 }) }} /></Row>
          <Row label={t.to}><NumberField label={t.to} value={Math.round(clip.max * 100)} min={Math.round(clip.min * 100)} max={100} step={1} decimals={0} unit="%" onChange={value => { set({ max: value / 100 }) }} /></Row>
        </>
      )}
    </section>
  )
}

function ViewSection({ topology, view, t, onLook, onSelect }: InspectorProps): ReactElement {
  const id = useId(), [draft, setDraft] = useState(''), [missing, setMissing] = useState(false)
  const find = (): void => {
    if (draft.trim() === '') return
    const atom = /^\d+$/.test(draft.trim()) ? atomWithId(topology, Number(draft)) : undefined
    setMissing(atom === undefined)
    if (atom !== undefined) { onSelect(atom); setDraft('') }
  }
  return (
    <section>
      <h3>{t.view}</h3>
      <Row label={t.lookAlong}>
        <div className={controls.actions} role="group" aria-label={t.lookAlong}>
          {(['x', 'y', 'z', 'iso'] as const).map(direction => (
            <button key={direction} type="button" disabled={view === undefined} aria-label={direction === 'iso' ? '3D' : t.viewAlong(direction.toUpperCase())} onClick={() => { onLook(direction) }}>{direction === 'iso' ? '3D' : direction.toUpperCase()}</button>
          ))}
        </div>
      </Row>
      <Row label={t.selectAtom} htmlFor={`${id}atom`}>
        <input
          id={`${id}atom`} className={controls.text} inputMode="numeric" autoComplete="off" value={draft} aria-invalid={missing || undefined} aria-describedby={missing ? `${id}missing` : undefined}
          onChange={event => { setDraft(event.target.value); setMissing(false) }} onKeyDown={event => { if (event.key === 'Enter') find() }} onBlur={find}
        />
      </Row>
      {missing && <p id={`${id}missing`} className={css.missing} role="alert">{t.noAtom}</p>}
    </section>
  )
}

/** Also in the timeline where that has room for them. */
function PlaybackSection({ player, t }: InspectorProps): ReactElement | null {
  const id = useId(), frames = usePlayer(player, s => s.progress.indexedFrames), fps = usePlayer(player, s => s.fps), loop = usePlayer(player, s => s.loop)
  if (frames < 2) return null
  return (
    <section>
      <h3>{t.playback}</h3>
      <Row label={t.speed} htmlFor={`${id}speed`}>
        <Select id={`${id}speed`} label={t.speed} value={String(fps)} options={SPEEDS.map(speed => ({ value: String(speed), label: t.fps(speed) }))} onChange={value => { player.setFps(Number(value)) }} />
      </Row>
      <Row label={t.loop}><Switch label={t.loop} checked={loop} onChange={value => { player.setLoop(value) }} /></Row>
    </section>
  )
}

function DataSection({ player, header, machine, dataAsked, topology, unit, t }: InspectorProps): ReactElement {
  const root = useRef<HTMLElement>(null)
  useEffect(() => {
    if (dataAsked === 0) return
    root.current?.focus({ preventScroll: true })
    root.current?.scrollIntoView({ block: 'start' })
  }, [dataAsked])
  const cell = usePlayer(player, s => s.frame?.cell), scalars = usePlayer(player, s => s.frame?.scalars), progress = usePlayer(player, s => s.progress)
  const step = usePlayer(player, s => s.progress.indexedFrames === 1 ? s.frame?.step : undefined), { failure, notices } = progress, reading = !progress.complete && failure === undefined
  const parameters = cell === undefined ? undefined : cellParameters(cell)
  return (
    <section ref={root} tabIndex={-1} aria-label={t.data}>
      <h3>{t.data}</h3>
      <dl>
        {machine !== undefined && <KeyValue label={t.machine}>{machine}</KeyValue>}
        <KeyValue label={t.atomCount}>{formatCount(topology.atomCount)}</KeyValue>
        {parameters !== undefined && cell !== undefined && (
          <>
            <KeyValue label={t.lengths}>{parameters.lengths.map(value => value.toFixed(2)).join('  ')}{unit === '' ? '' : ` ${unit}`}</KeyValue>
            <KeyValue label={t.angles}>{parameters.angles.map(value => value.toFixed(1)).join('  ')}°</KeyValue>
            <KeyValue label={t.periodic}>{['a', 'b', 'c'].filter((_, axis) => cell.periodic[axis]).join(' ') || t.none}</KeyValue>
          </>
        )}
        {step !== undefined && <KeyValue label={t.stepLabel}>{formatCount(step)}</KeyValue>}
        {Object.entries(scalars ?? {}).map(([name, value]) => <KeyValue key={name} label={name}>{Number.isInteger(value) ? String(value) : value.toPrecision(7)}</KeyValue>)}
        <KeyValue label={t.format}>{t.formats[header.format]}</KeyValue>
        <KeyValue label={t.files}>{header.sources.map(source => <span key={source} className={css.file} title={source}>{baseName(source)}</span>)}</KeyValue>
      </dl>
      {reading && progress.bytesTotal > 0 && <p className={css.note}>{t.loadingBytes(formatBytes(progress.bytesRead), formatBytes(progress.bytesTotal))}</p>}
      {failure !== undefined && <p className={css.note}>{t.indexFailed(baseName(failure.source), failure.message)}</p>}
      {notices.map(notice => <p key={`${notice.code}${notice.source}`} className={css.note}>{t.notice({ ...notice, source: baseName(notice.source) })}</p>)}
    </section>
  )
}
