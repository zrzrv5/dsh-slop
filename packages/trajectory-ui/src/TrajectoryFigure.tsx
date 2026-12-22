import type { AtomView, CameraState, CreateAtomView, Frame, TrajectoryClient, ViewInsets } from '@dsh-slop/workbench-contract'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { AtomStage, type StageHandle } from './AtomStage.tsx'
import { IconButton } from './controls.tsx'
import { baseName, formatCount, frameTotal, unitText } from './format.ts'
import { useClientPlayer, useTheme } from './hooks.ts'
import { AtomsIcon, CloseIcon, SidebarIcon } from './icons.tsx'
import { claimLiveFigure, type LiveFigure } from './live-figure.ts'
import { messages, type Messages, type ViewerLocale } from './messages.ts'
import { CellLabels } from './overlays.tsx'
import type { TrajectoryPlayer } from './player.ts'
import { defaultSettings, type Theme, type TrajectorySource, type ViewerState, type ViewSettings } from './state.ts'
import { StillCanvas, type FrameFeed } from './StillCanvas.tsx'
import { Timeline } from './Timeline.tsx'
import { SourceState } from './TrajectoryViewer.tsx'
import css from './figure.module.css'
import tokens from './tokens.module.css'

export interface TrajectoryFigureProps {
  readonly source: TrajectorySource
  readonly name?: string
  readonly machine?: string
  readonly caption?: string
  /** Frame to show, from 0. */
  readonly frame?: number
  /** A picture made earlier. Without one, and after 3D was used, the frame is drawn here without WebGL. */
  readonly image?: string
  /** Replaces the line under the caption. */
  readonly summary?: ReactNode
  /** Placed beside "Open in sidebar". */
  readonly actions?: ReactNode
  readonly settings?: Partial<ViewSettings>
  readonly camera?: CameraState
  readonly createAtomView: CreateAtomView
  readonly locale?: ViewerLocale
  readonly theme?: Theme
  /** Receives the frame, camera and settings on screen, for the viewer's `initialState`. */
  readonly onOpenInSidebar?: (state: ViewerState) => void
  readonly onRetry?: () => void
  readonly onSignIn?: () => void
  readonly cacheBytes?: number
}

/** One small picture in a Chat. 3D starts when it is pressed; one figure at a time is live. `--stv-figure-height` sets the height of the picture. */
export function TrajectoryFigure(props: TrajectoryFigureProps): ReactElement {
  const { source, locale } = props, t = messages(locale), theme = useTheme(props.theme)
  return (
    <figure className={`${tokens.tokens} ${css.figure}`} data-theme={theme} lang={locale ?? 'en'}>
      {source.status === 'ready'
        ? <ReadyFigure {...props} client={source.client} theme={theme} t={t} />
        : (
          <>
            <div className={css.picture} data-state={source.status}><SourceState source={source} t={t} onRetry={props.onRetry} onSignIn={props.onSignIn} /></div>
            {((props.caption ?? props.name ?? props.summary ?? props.actions) !== undefined) && (
              <figcaption>
                <div><p className={css.caption}>{props.caption ?? baseName(props.name ?? '')}</p>{props.summary !== undefined && <div className={css.meta}>{props.summary}</div>}</div>
                {props.actions !== undefined && <div className={css.actions}>{props.actions}</div>}
              </figcaption>
            )}
          </>
        )}
    </figure>
  )
}

interface ReadyFigureProps extends TrajectoryFigureProps { readonly client: TrajectoryClient; readonly theme: Theme; readonly t: Messages }

function ReadyFigure(props: ReadyFigureProps): ReactElement {
  const { client, t, theme, machine, caption, summary, actions, onOpenInSidebar } = props
  const [phase, setPhase] = useState<'still' | 'starting' | 'live'>('still'), [flat, setFlat] = useState(false)
  const [used, setUsed] = useState(false), image = used ? undefined : props.image, [held, setHeld] = useState<{ readonly client: TrajectoryClient; readonly frame: Frame }>(), [failed, setFailed] = useState(false)
  const start = props.frame ?? 0, [moved, setMoved] = useState<number>()
  const settings = useMemo<ViewSettings>(() => ({ ...defaultSettings, ...props.settings }), [props.settings])
  const [camera, setCamera] = useState(props.camera), box = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<AtomView>(), view = useRef<AtomView>(undefined), running = useRef<TrajectoryPlayer>(undefined), released = useRef<() => void>(undefined)
  const progress = useSyncExternalStore(useCallback(listener => client.onProgress(listener), [client]), () => client.progress)
  const link = useSyncExternalStore(useCallback(listener => client.onLink(listener), [client]), () => client.link)

  // The wanted frame may not be indexed yet, and a shorter file than expected ends the wait at its last frame.
  const settled = progress.complete || progress.failure !== undefined, wanted = moved ?? start
  const index = settled ? Math.max(0, Math.min(wanted, progress.indexedFrames - 1)) : wanted, ready = index < progress.indexedFrames
  const shelf = useRef<HTMLDivElement>(null), hasTimeline = progress.indexedFrames > 1 || !settled
  const insets = useCallback((): ViewInsets => {
    const bottom = box.current === null || shelf.current === null ? 0 : box.current.getBoundingClientRect().bottom - shelf.current.getBoundingClientRect().top
    return { top: 0, right: 0, bottom: Math.max(0, bottom), left: 0 }
  }, [])
  // The frame of an earlier client stays up until its successor has one.
  const frame = held?.frame, current = held?.client === client && frame?.index === index
  useEffect(() => {
    if (image !== undefined || phase === 'live' || current || !ready) return
    const controller = new AbortController()
    setFailed(false)
    client.frame(index, controller.signal).then(next => { setHeld({ client, frame: next }) }, () => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort() }
  }, [client, index, ready, image, phase, current, link])

  const player = useClientPlayer(phase === 'live' ? client : undefined, { startFrame: index, maxBytes: props.cacheBytes ?? 64 * 1024 * 1024 }), live = phase === 'live' && player !== undefined
  useLayoutEffect(() => { running.current = player })

  /** Leaves a picture seen from the same side behind, and frees the WebGL context. */
  const stop = useCallback(async (): Promise<void> => {
    const last = running.current, seen = last?.getSnapshot().frame
    if (last !== undefined) { setMoved(last.destination); setUsed(true) }
    if (last !== undefined && seen !== undefined) setHeld({ client: last.client, frame: seen })
    if (view.current !== undefined) setCamera(view.current.camera)
    await new Promise<void>(resolve => {
      const others = released.current
      if (view.current === undefined) resolve()
      else released.current = () => { others?.(); resolve() }
      setPhase('still')
    })
  }, [])
  const onStage = useCallback((stage: StageHandle | undefined): void => {
    view.current = stage?.view
    setShown(stage?.view)
    if (stage !== undefined) return
    released.current?.()
    released.current = undefined
  }, [])

  // The pressed button goes away; the one that takes its place gets the focus.
  const refocus = useRef(false)
  useLayoutEffect(() => {
    if (!refocus.current || phase === 'starting' || (phase === 'live' && !live)) return
    refocus.current = false
    box.current?.querySelector<HTMLElement>(`:scope > button`)?.focus({ preventScroll: true })
  }, [phase, live])

  const claim = useRef<LiveFigure>(undefined)
  const begin = async (): Promise<void> => {
    refocus.current = true
    setPhase('starting')
    const mine: LiveFigure = { stop }
    claim.current = mine
    if (await claimLiveFigure(mine)) setPhase('live')
    else setPhase('still')
  }
  useEffect(() => {
    if (phase !== 'live') return
    // The visible part of the page is smaller than the window while a phone's keyboard is open.
    const measure = (): void => { box.current?.style.setProperty('--stv-visible-height', `${visualViewport?.height ?? innerHeight}px`) }
    measure()
    visualViewport?.addEventListener('resize', measure)
    const observer = new IntersectionObserver(entries => { if (entries.at(-1)?.isIntersecting === false) void stop() })
    if (box.current !== null) observer.observe(box.current)
    return () => {
      visualViewport?.removeEventListener('resize', measure)
      observer.disconnect()
      claim.current?.done?.()
    }
  }, [phase, stop])
  // The page keeps scrolling over a live figure; pinching or holding Ctrl zooms the model.
  useEffect(() => {
    const element = box.current
    if (element === null) return
    const onWheel = (event: WheelEvent): void => { if (!event.ctrlKey && !event.metaKey) event.stopPropagation() }
    element.addEventListener('wheel', onWheel, { capture: true, passive: true })
    return () => { element.removeEventListener('wheel', onWheel, { capture: true }) }
  }, [])

  const feed = useMemo<FrameFeed>(() => ({ subscribe: () => () => {}, getSnapshot: () => ({ frame }) }), [frame])
  const { topology, sources } = client.header, unit = unitText(client.header.lengthUnit), name = baseName(props.name ?? sources[0] ?? ''), total = frameTotal(progress).text
  const drawn = image !== undefined || frame !== undefined, trouble = failed && link !== 'lost' && !live ? t.frameFailed(formatCount(index + 1)) : undefined
  const open = (): void => {
    const seenFrom = view.current?.camera ?? camera
    onOpenInSidebar?.({ frame: running.current?.destination ?? index, settings, ...(seenFrom === undefined ? {} : { camera: seenFrom }) })
  }
  return (
    <>
      <div className={css.picture} ref={box} data-live={live || undefined}>
        {live
          ? (
            <>
              <AtomStage player={player} topology={topology} createAtomView={props.createAtomView} settings={settings} theme={theme} background={null} selection={[]} camera={camera} insets={insets} onStage={onStage} onUnavailable={() => { setFlat(true); setPhase('still') }} />
              {shown !== undefined && settings.showCell && <CellLabels view={shown} player={player} unit={unit} />}
              {hasTimeline && <div className={css.shelf} ref={shelf}><Timeline player={player} sources={sources} t={t} simple /></div>}
              <IconButton className={css.stop} label={t.stop3d} onClick={() => { refocus.current = true; void stop() }}><CloseIcon size={16} /></IconButton>
            </>
          )
          : (
            <>
              {image !== undefined
                ? <img src={image} alt="" />
                : frame !== undefined
                  ? <StillCanvas player={feed} topology={held?.client.header.topology ?? topology} settings={settings} theme={theme} unit={unit} camera={camera} />
                  : failed ? <p className={css.nothing}>{trouble}</p> : <SourceState source={{ status: 'loading', ...(ready ? {} : { bytesRead: progress.bytesRead, bytesTotal: progress.bytesTotal }) }} t={t} onRetry={undefined} onSignIn={undefined} />}
              {!flat && drawn && <button type="button" className={css.start} title={t.start3d} aria-label={`${t.start3d}: ${caption ?? name}`} disabled={phase !== 'still'} onClick={() => { void begin() }}><span><AtomsIcon size={16} /></span></button>}
            </>
          )}
      </div>
      <figcaption>
        <div>
          <p className={css.caption} title={name}>{caption ?? name}</p>
          <div className={css.meta}>
            {summary ?? <>
              <span>{t.atoms(topology.atomCount)}</span>
              {hasTimeline && <span>{t.frameOf(formatCount(index + 1), total)}</span>}
              {machine !== undefined && <span>{machine}</span>}
            </>}
          </div>
          {link === 'lost' && <p className={css.warn}>{t.linkLost}</p>}
          {drawn && trouble !== undefined && <p className={css.warn}>{trouble}</p>}
          {flat && <p className={css.warn}>{t.noWebgl}</p>}
        </div>
        {(actions !== undefined || onOpenInSidebar !== undefined) && (
          <div className={css.actions}>
            {actions}
            {onOpenInSidebar !== undefined && <IconButton label={t.openInSidebar} onClick={open}><SidebarIcon /></IconButton>}
          </div>
        )}
      </figcaption>
    </>
  )
}
