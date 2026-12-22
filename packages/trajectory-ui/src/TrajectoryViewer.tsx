import type { AtomView, CreateAtomView, MeasureDistance, Topology, TrajectoryClient, TrajectoryNotice, ViewDirection, ViewInsets } from '@dsh-slop/workbench-contract'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { AtomStage, type StageHandle } from './AtomStage.tsx'
import { lookOrFlip, rotate, zoom } from './camera.ts'
import { IconButton } from './controls.tsx'
import { baseName, formatBytes, formatCell, formatCount, splitName } from './format.ts'
import { useFold, usePlayer, useSize, useTheme } from './hooks.ts'
import { AtomsIcon, ChevronIcon, ControlsIcon, CopyImageIcon, FitIcon, WarningIcon } from './icons.tsx'
import { copyImage } from './image.ts'
import { Inspector } from './Inspector.tsx'
import { messages, type Messages, type ViewerLocale } from './messages.ts'
import { Gizmo, SelectionCard, SelectionMarks } from './overlays.tsx'
import { TrajectoryPlayer } from './player.ts'
import { atomId, atomWithId, speciesCounts, speciesStyles } from './species.ts'
import { defaultSettings, type Theme, type TrajectorySource, type ViewerErrorCode, type ViewerState, type ViewSettings } from './state.ts'
import { StillCanvas } from './StillCanvas.tsx'
import { Timeline } from './Timeline.tsx'
import tokens from './tokens.module.css'
import css from './viewer.module.css'

export interface TrajectoryViewerProps {
  readonly source: TrajectorySource
  /** File name to show. Defaults to the first source of the trajectory. */
  readonly name?: string
  readonly machine?: string
  readonly createAtomView: CreateAtomView
  readonly measureDistance: MeasureDistance
  readonly locale?: ViewerLocale
  /** Follows DSH when absent. */
  readonly theme?: Theme
  /** Applied when a trajectory opens, for example from a Chat figure. */
  readonly initialState?: Partial<ViewerState>
  /** Called shortly after the frame, camera or settings settle, so a remounted pane can return to them. */
  readonly onStateChange?: (state: ViewerState) => void
  /** Open the source again, after an error or after reading stopped early. */
  readonly onRetry?: () => void
  /** Offer the Machine's existing sign-in. */
  readonly onSignIn?: () => void
  /** Upper bound for frames kept in the browser. */
  readonly cacheBytes?: number
  readonly className?: string
}

/** The full viewer. Fills its container, which must have a height. */
export function TrajectoryViewer(props: TrajectoryViewerProps): ReactElement {
  const { source, machine, locale, className, onRetry, onSignIn } = props
  const t = messages(locale), theme = useTheme(props.theme)
  return (
    <section className={`${tokens.tokens} ${css.viewer} ${className ?? ''}`} data-theme={theme} lang={locale ?? 'en'} aria-label={props.name ?? t.viewport}>
      {source.status === 'ready'
        ? <Ready {...props} client={source.client} theme={theme} t={t} />
        : (
          <div className={css.stage}>
            {props.name !== undefined && source.status !== 'empty' && <div className={css.top}><div className={css.info}><Title name={props.name} more={0} link={undefined} /><p className={css.facts}>{machine !== undefined && <span>{machine}</span>}</p></div></div>}
            <SourceState source={source} t={t} onRetry={onRetry} onSignIn={onSignIn} />
          </div>
        )}
    </section>
  )
}

export function SourceState({ source, t, onRetry, onSignIn }: { readonly source: Exclude<TrajectorySource, { status: 'ready' }>; readonly t: Messages; readonly onRetry: (() => void) | undefined; readonly onSignIn: (() => void) | undefined }): ReactElement {
  if (source.status === 'loading') return <div className={css.message} role="status"><ByteProgress read={source.bytesRead} total={source.bytesTotal} t={t} /></div>
  const text = source.status === 'empty' ? t.empty : t.errors[source.code]
  return (
    <div className={css.message} role={source.status === 'error' ? 'alert' : undefined}>
      <span className={css.emblem} data-error={source.status === 'error' || undefined}>{source.status === 'empty' ? <AtomsIcon size={28} /> : <WarningIcon size={24} />}</span>
      <h2>{text.title}</h2>
      <p>{text.next}</p>
      {source.status === 'error' && source.detail !== undefined && <code>{source.detail}</code>}
      {source.status === 'error' && <ErrorAction code={source.code} t={t} onRetry={onRetry} onSignIn={onSignIn} />}
    </div>
  )
}

function ErrorAction({ code, t, onRetry, onSignIn }: { readonly code: ViewerErrorCode; readonly t: Messages; readonly onRetry: (() => void) | undefined; readonly onSignIn: (() => void) | undefined }): ReactElement | null {
  if (code === 'not-connected' && onSignIn !== undefined) return <button type="button" className={css.primary} onClick={onSignIn}>{t.signIn}</button>
  return onRetry === undefined ? null : <button type="button" className={css.primary} onClick={onRetry}>{t.retry}</button>
}

function ByteProgress({ read, total, t }: { readonly read: number | undefined; readonly total: number | undefined; readonly t: Messages }): ReactElement {
  const known = read !== undefined && total !== undefined && total > 0
  const label = known ? t.loadingBytes(formatBytes(read), formatBytes(total)) : t.loading
  return (
    <div className={css.progress}>
      <div role="progressbar" aria-label={label} {...(known ? { 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.floor(read / total * 100) } : {})}><i style={{ width: known ? `${Math.min(100, read / total * 100)}%` : 0 }} /></div>
      <span>{label}</span>
    </div>
  )
}

function Title({ name, more, link }: { readonly name: string; readonly more: number; readonly link: 'live' | 'lost' | undefined }): ReactElement {
  const [head, tail] = splitName(baseName(name))
  return (
    <h2 className={css.title} title={name}>
      {link !== undefined && <i className={css.link} data-link={link} />}
      <span>{head}</span><span>{tail}</span>{more > 0 && <small>+{more}</small>}
    </h2>
  )
}

interface ReadyProps extends TrajectoryViewerProps { readonly client: TrajectoryClient; readonly theme: Theme; readonly t: Messages }

function Ready(props: ReadyProps): ReactElement {
  const { client, cacheBytes } = props
  const [player, setPlayer] = useState<TrajectoryPlayer>()
  const startFrame = useRef(props.initialState?.frame)
  useEffect(() => {
    const next = new TrajectoryPlayer(client, { ...(cacheBytes === undefined ? {} : { maxBytes: cacheBytes }), ...(startFrame.current === undefined ? {} : { startFrame: startFrame.current }) })
    setPlayer(next)
    return () => { next.dispose() }
  }, [client, cacheBytes])
  return player === undefined ? <div className={css.stage} /> : <Workspace {...props} player={player} />
}

/** Narrow or short panes put the controls where they leave the most picture. */
const placementFor = (width: number, height: number): 'sheet' | 'docked' => width >= 720 || (width >= 560 && height < 480) ? 'docked' : 'sheet'

function Workspace(props: ReadyProps & { readonly player: TrajectoryPlayer }): ReactElement {
  const { client, player, theme, t, machine, createAtomView, measureDistance, initialState, onStateChange, onRetry } = props
  const root = useRef<HTMLDivElement>(null), size = useSize(root), fold = useFold(root, size)
  const placement = fold !== undefined ? (fold.axis === 'x' ? 'docked' : 'sheet') : placementFor(size?.width ?? 420, size?.height ?? 800)
  const stageBox = useRef<HTMLDivElement>(null), top = useRef<HTMLDivElement>(null), bottom = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState<StageHandle>(), view = stage?.view
  const [settings, setSettings] = useState<ViewSettings>({ ...defaultSettings, ...initialState?.settings })
  const [inspecting, setInspecting] = useState<boolean>(), open = inspecting ?? (placement === 'docked' && (size?.width ?? 0) >= 900)
  const [selection, setSelection] = useState<readonly number[]>([])
  const [flat, setFlat] = useState(false), [context, setContext] = useState<'ready' | 'lost'>('ready'), [toast, setToast] = useState<string>()
  const camera = useRef(initialState?.camera)
  const { header } = client, topology = usePlayer(player, s => s.frame?.topology ?? header.topology), unit = header.lengthUnit === 'angstrom' ? 'Å' : ''
  const hasTimeline = usePlayer(player, s => s.progress.indexedFrames > 1 || !(s.progress.complete || s.progress.failure !== undefined))
  const background = useBackground(root, theme)

  const foldAt = useRef(fold)
  useLayoutEffect(() => {
    if (foldAt.current === fold) return
    foldAt.current = fold
    stage?.refit()
  }, [fold, stage])
  const insets = useCallback((): ViewInsets => {
    const box = stageBox.current?.getBoundingClientRect(), above = top.current?.getBoundingClientRect(), below = bottom.current?.getBoundingClientRect()
    if (box === undefined) return { top: 0, right: 0, bottom: 0, left: 0 }
    const under = above === undefined ? 0 : Math.max(0, above.bottom - box.top), crease = foldAt.current
    // Half open like a laptop, the model stands above the hinge.
    const floor = Math.max(below === undefined ? 0 : box.bottom - below.top, crease?.axis === 'y' ? box.height - crease.start : 0, 0)
    // Normally the model sits below the file card. A low, wide stage has more room beside it.
    const left = Math.max(0, ...Array.from(top.current?.children ?? [], card => card.getBoundingClientRect().right - box.left)), right = 88
    const beside = Math.min(box.width - left - right, box.height - floor), beneath = Math.min(box.width, box.height - under - floor)
    return beside > beneath ? { top: 0, bottom: floor, left, right } : { top: under, bottom: floor, left: 0, right: 0 }
  }, [])

  // Atoms are followed by id when a frame brings its own atom list.
  const previous = useRef(topology)
  useEffect(() => {
    const from = previous.current
    previous.current = topology
    if (from !== topology) setSelection(held => held.length === 0 ? held : held.flatMap(atom => atomWithId(topology, atomId(from, atom)) ?? []))
  }, [topology])

  // A third atom starts a new measurement, so no modifier key is needed on a phone.
  const select = useCallback((atom: number): void => {
    setSelection(held => held.includes(atom) ? held.filter(other => other !== atom) : held.length >= 2 ? [atom] : [...held, atom])
  }, [])
  // The card covers more of the stage when it appears or gains the distance. Clearing it moves nothing.
  const selected = useRef(0)
  useLayoutEffect(() => {
    if (selection.length > selected.current) stage?.refit()
    selected.current = selection.length
  }, [selection, stage])
  const onPick = useCallback((pick: { readonly atom: number } | null): void => { if (pick === null) setSelection([]); else select(pick.atom) }, [select])

  const look = useCallback((direction: ViewDirection): void => {
    view?.look(lookOrFlip(view, direction), { animate: !matchMedia('(prefers-reduced-motion: reduce)').matches })
  }, [view])

  useStateReport(player, view, settings, onStateChange)
  useEffect(() => {
    if (toast === undefined) return
    const timer = setTimeout(() => { setToast(undefined) }, 2500)
    return () => { clearTimeout(timer) }
  }, [toast])

  const copy = (): void => {
    if (view === undefined) return
    copyImage(view, `${baseName(props.name ?? header.sources[0] ?? 'trajectory')}-${player.getSnapshot().target + 1}`)
      .then(result => { setToast(result === 'copied' ? t.copied : t.saved) }, () => { setToast(t.copyFailed) })
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as HTMLElement
    if (target.closest('input, select, textarea') !== null || (event.key === ' ' && target.closest('button') !== null)) return
    const arrows: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const arrow = arrows[event.key], current = stage
    if (arrow !== undefined && event.shiftKey) { if (current !== undefined) { current.moved(); rotate(current.view, arrow[0] * 10, arrow[1] * 10) } }
    else if (arrow !== undefined && arrow[0] !== 0) player.step(arrow[0])
    else if (event.key === ' ') player.toggle()
    else if (event.key === 'PageUp') player.step(10)
    else if (event.key === 'PageDown') player.step(-10)
    else if (event.key === 'Home') player.seek(0)
    else if (event.key === 'End') player.seek(player.getSnapshot().progress.indexedFrames - 1)
    else if (event.key === '+' || event.key === '=') { if (current !== undefined) { current.moved(); zoom(current.view, 1.15) } }
    else if (event.key === '-') { if (current !== undefined) { current.moved(); zoom(current.view, 1 / 1.15) } }
    else if (event.key === 'x' || event.key === 'y' || event.key === 'z') look(event.key)
    else if (event.key === '0') look('iso')
    else if (event.key === 'f') current?.fit()
    else if (event.key === 'Escape' && selection.length > 0) setSelection([])
    else return
    event.preventDefault()
  }

  return (
    <div className={css.workspace} ref={root} data-placement={placement} onKeyDown={onKeyDown}>
      <div className={css.stage} ref={stageBox}>
        <div className={css.viewport} tabIndex={0} role="group" aria-label={t.viewport} aria-description={t.keys}>
          {flat
            ? <StillCanvas player={player} topology={topology} settings={settings} theme={theme} insets={insets} />
            : (
              <AtomStage
                player={player} topology={topology} createAtomView={createAtomView} settings={settings} theme={theme} background={background} selection={selection}
                camera={camera.current} insets={insets} onPick={onPick} onStage={setStage} onContext={setContext} onUnavailable={() => { setFlat(true) }}
              />
            )}
          {view !== undefined && selection.length > 0 && <SelectionMarks view={view} player={player} selection={selection} settings={settings} measureDistance={measureDistance} />}
        </div>
        <div className={css.top} ref={top}>
          <Info player={player} name={props.name ?? header.sources[0] ?? ''} more={Math.max(0, header.sources.length - 1)} machine={machine} atoms={topology.atomCount} unit={unit} showStep={!hasTimeline} t={t} />
          {!open && <Legend topology={topology} settings={settings} t={t} onChange={setSettings} />}
        </div>
        <div className={css.side}>
          <div className={css.tools} role="toolbar" aria-orientation="vertical" aria-label={t.view}>
            <IconButton label={t.controls} pressed={open} onClick={() => { setInspecting(!open) }}><ControlsIcon /></IconButton>
            <IconButton label={t.fit} disabled={view === undefined} onClick={() => { stage?.fit() }}><FitIcon /></IconButton>
            <IconButton label={t.copyImage} disabled={view === undefined} onClick={copy}><CopyImageIcon /></IconButton>
          </div>
          {view !== undefined && <Gizmo view={view} onLook={look} />}
        </div>
        <div className={css.bottom} ref={bottom} style={fold?.axis === 'x' && !open && size !== undefined ? { right: size.width - fold.start + 12 } : undefined}>
          <Status player={player} context={context} flat={flat} toast={toast} t={t} onRetry={onRetry} />
          {selection.length > 0 && <SelectionCard player={player} topology={topology} selection={selection} settings={settings} unit={unit} measureDistance={measureDistance} t={t} onClear={() => { setSelection([]) }} />}
          {hasTimeline && <Timeline player={player} sources={header.sources} t={t} />}
        </div>
      </div>
      {open && (
        <Inspector
          player={player} header={header} topology={topology} settings={settings} unit={unit} t={t} view={view} placement={placement} fold={fold} extent={fold === undefined || size === undefined ? undefined : (fold.axis === 'x' ? size.width : size.height) - fold.end}
          onChange={setSettings} onLook={look} onSelect={select} onClose={() => { setInspecting(false) }}
        />
      )}
    </div>
  )
}

function Info({ player, name, more, machine, atoms, unit, showStep, t }: { readonly player: TrajectoryPlayer; readonly name: string; readonly more: number; readonly machine: string | undefined; readonly atoms: number; readonly unit: string; readonly showStep: boolean; readonly t: Messages }): ReactElement {
  const link = usePlayer(player, s => s.link), progress = usePlayer(player, s => s.progress), cell = usePlayer(player, s => s.frame?.cell), step = usePlayer(player, s => s.frame?.step)
  return (
    <div className={css.info}>
      <Title name={name} more={more} link={link} />
      <p className={css.facts}>
        {machine !== undefined && <span>{machine}</span>}
        <span>{t.atoms(atoms)}</span>
        {cell !== undefined && <span>{formatCell(cell, unit)}</span>}
        {showStep && step !== undefined && <span>{t.step(step)}</span>}
      </p>
      {!progress.complete && progress.failure === undefined && <ByteProgress read={progress.bytesRead} total={progress.bytesTotal} t={t} />}
      {progress.notices.length > 0 && <Notices notices={progress.notices} t={t} />}
    </div>
  )
}

/** Open from the start where there is room, because a cut-off file is worth knowing about. */
function Notices({ notices, t }: { readonly notices: readonly TrajectoryNotice[]; readonly t: Messages }): ReactElement {
  const root = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    const stage = root.current?.closest(`.${css.stage}`)
    if (root.current !== null && stage) root.current.open = stage.clientWidth >= 560 && stage.clientHeight >= 560
  }, [])
  return (
    <details className={css.notices} ref={root}>
      <summary>{notices.some(notice => notice.code === 'truncated') && <WarningIcon size={14} />}{t.notices(notices.length)}<ChevronIcon size={14} /></summary>
      {notices.map(notice => <p key={`${notice.code}${notice.source}`}>{t.notice({ ...notice, source: baseName(notice.source) })}</p>)}
    </details>
  )
}

function Legend({ topology, settings, t, onChange }: { readonly topology: Topology; readonly settings: ViewSettings; readonly t: Messages; readonly onChange: (settings: ViewSettings) => void }): ReactElement {
  const styles = speciesStyles(topology, settings), counts = useMemo(() => speciesCounts(topology), [topology])
  return (
    <ul className={css.legend} aria-label={t.species}>
      {topology.species.map(({ label }, index) => {
        const { color, visible } = styles[index]!
        return (
          <li key={label}>
            <button type="button" role="switch" aria-checked={visible} aria-label={t.showSpecies(label)} title={t.showSpecies(label)} onClick={() => { onChange({ ...settings, hidden: visible ? [...settings.hidden, label] : settings.hidden.filter(hidden => hidden !== label) }) }}>
              <i style={{ background: color }} />{label}<span>{formatCount(counts[index]!)}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** One line for whatever needs attention most. */
function Status({ player, context, flat, toast, t, onRetry }: { readonly player: TrajectoryPlayer; readonly context: 'ready' | 'lost'; readonly flat: boolean; readonly toast: string | undefined; readonly t: Messages; readonly onRetry: (() => void) | undefined }): ReactElement {
  const link = usePlayer(player, s => s.link), failed = usePlayer(player, s => s.failed), failure = usePlayer(player, s => s.progress.failure)
  let content: ReactNode, warn = true
  if (toast !== undefined) { content = toast; warn = false }
  else if (context === 'lost') content = t.contextLost
  else if (link === 'lost') content = t.linkLost
  else if (failure !== undefined) content = <>{t.indexFailed(baseName(failure.source), failure.message)}{onRetry !== undefined && <button type="button" onClick={onRetry}>{t.retry}</button>}</>
  else if (failed !== undefined) content = <>{t.frameFailed(formatCount(failed + 1))}<button type="button" onClick={() => { player.retry() }}>{t.retry}</button></>
  else if (flat) content = t.noWebgl
  return <div className={css.statusLine} role="status">{content !== undefined && <p data-warn={warn || undefined}>{warn && <WarningIcon size={15} />}<span>{content}</span></p>}</div>
}

/** The pane's own colour, so the canvas and a copied image match the theme around them. */
function useBackground(ref: RefObject<HTMLElement | null>, theme: Theme): string {
  const [color, setColor] = useState(theme === 'dark' ? '#151517' : '#ffffff')
  useLayoutEffect(() => {
    const viewer = ref.current?.closest('section')
    if (viewer == null) return
    const match = /^rgba?\((\d+), (\d+), (\d+)/.exec(getComputedStyle(viewer).backgroundColor)
    setColor(match === null ? (theme === 'dark' ? '#151517' : '#ffffff') : `#${match.slice(1, 4).map(part => Number(part).toString(16).padStart(2, '0')).join('')}`)
  }, [ref, theme])
  return color
}

function useStateReport(player: TrajectoryPlayer, view: AtomView | undefined, settings: ViewSettings, report: ((state: ViewerState) => void) | undefined): void {
  const latest = useRef(report), camera = useRef<ViewerState['camera']>(undefined)
  useLayoutEffect(() => { latest.current = report })
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, frame = player.getSnapshot().target
    const send = (): void => {
      timer = undefined
      if (view !== undefined) camera.current = view.camera
      latest.current?.({ frame, settings, ...(camera.current === undefined ? {} : { camera: camera.current }) })
    }
    const later = (): void => { clearTimeout(timer); timer = setTimeout(send, 400) }
    const offs = [player.subscribe(() => {
      const { target, playing } = player.getSnapshot()
      if (target === frame || playing) return
      frame = target
      later()
    })]
    if (view !== undefined) offs.push(view.on('camera', later))
    later()
    return () => {
      for (const off of offs) off()
      clearTimeout(timer)
    }
  }, [player, view, settings])
}
