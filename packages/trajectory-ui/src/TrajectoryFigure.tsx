import type { AtomView, CameraState, CreateAtomView, Frame, TrajectoryClient, ViewInsets } from '@dsh-slop/workbench-contract'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'
import { AtomStage, type StageHandle } from './AtomStage.tsx'
import { IconButton } from './controls.tsx'
import { baseName, formatCount, frameTotal } from './format.ts'
import { useTheme } from './hooks.ts'
import { AtomsIcon, CloseIcon, SidebarIcon } from './icons.tsx'
import { claimLiveFigure, type LiveFigure } from './live-figure.ts'
import { messages, type Messages, type ViewerLocale } from './messages.ts'
import { TrajectoryPlayer } from './player.ts'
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
  /** A picture made earlier. Without one, the frame is drawn here without WebGL. */
  readonly image?: string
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

/** One picture in a Chat. 3D starts when it is pressed; one figure at a time is live. */
export function TrajectoryFigure(props: TrajectoryFigureProps): ReactElement {
  const { source, locale } = props, t = messages(locale), theme = useTheme(props.theme)
  return (
    <figure className={`${tokens.tokens} ${css.figure}`} data-theme={theme} lang={locale ?? 'en'}>
      {source.status === 'ready'
        ? <ReadyFigure {...props} client={source.client} theme={theme} t={t} />
        : (
          <>
            <div className={css.picture} data-state={source.status}><SourceState source={source} t={t} onRetry={props.onRetry} onSignIn={props.onSignIn} /></div>
            {(props.caption ?? props.name) !== undefined && <figcaption><div><p className={css.caption}>{props.caption ?? baseName(props.name ?? '')}</p></div></figcaption>}
          </>
        )}
    </figure>
  )
}

interface ReadyFigureProps extends TrajectoryFigureProps { readonly client: TrajectoryClient; readonly theme: Theme; readonly t: Messages }

function ReadyFigure(props: ReadyFigureProps): ReactElement {
  const { client, t, theme, machine, caption, image, onOpenInSidebar } = props
  const [phase, setPhase] = useState<'still' | 'starting' | 'live'>('still'), [flat, setFlat] = useState(false)
  const [picture, setPicture] = useState(image), [frame, setFrame] = useState<Frame>(), [failed, setFailed] = useState(false)
  const start = props.frame ?? 0, [moved, setMoved] = useState<number>()
  const settings = useMemo<ViewSettings>(() => ({ ...defaultSettings, ...props.settings }), [props.settings])
  const camera = useRef(props.camera), box = useRef<HTMLDivElement>(null)
  const session = useRef<{ view: AtomView | undefined; player: TrajectoryPlayer; stopped: (() => void) | undefined }>(undefined)
  const [player, setPlayer] = useState<TrajectoryPlayer>()
  const progress = useSyncExternalStore(useCallback(listener => client.onProgress(listener), [client]), () => client.progress)
  const link = useSyncExternalStore(useCallback(listener => client.onLink(listener), [client]), () => client.link)

  // The wanted frame may not be indexed yet, and a shorter file than expected ends the wait at its last frame.
  const settled = progress.complete || progress.failure !== undefined
  const index = moved ?? (settled ? Math.max(0, Math.min(start, progress.indexedFrames - 1)) : start), ready = index < progress.indexedFrames
  // The timeline's place is kept free from the start, so the model neither moves nor hides when 3D starts.
  const shelf = useRef<HTMLDivElement>(null), hasTimeline = progress.indexedFrames > 1 || !settled
  const insets = useCallback((): ViewInsets => {
    const bottom = !hasTimeline || box.current === null || shelf.current === null ? 0 : box.current.getBoundingClientRect().bottom - shelf.current.getBoundingClientRect().top
    return { top: 0, right: 0, bottom: Math.max(0, bottom), left: 0 }
  }, [hasTimeline])
  useEffect(() => {
    if (picture !== undefined || !ready) return
    const controller = new AbortController()
    setFailed(false)
    client.frame(index, controller.signal).then(setFrame, () => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort() }
  }, [client, index, ready, picture, link])

  /** Leaves a picture of the last view behind, then frees the WebGL context. */
  const stop = useCallback(async (): Promise<void> => {
    const live = session.current
    if (live === undefined) { setPhase('still'); return }
    if (live.view !== undefined) {
      camera.current = live.view.camera
      const capture = live.view.capture({ scale: 2, transparent: true }).then(blob => { setPicture(URL.createObjectURL(blob)) }, () => { setPicture(undefined) })
      await Promise.race([capture, new Promise(resolve => setTimeout(resolve, 500))])
    }
    if (session.current !== live) return
    setMoved(live.player.getSnapshot().target)
    await new Promise<void>(resolve => {
      if (live.view === undefined) resolve()
      else live.stopped = resolve
      setPhase('still')
      setPlayer(undefined)
    })
  }, [])
  useEffect(() => () => { if (picture?.startsWith('blob:') === true && picture !== image) URL.revokeObjectURL(picture) }, [picture, image])

  const claim = useRef<LiveFigure>(undefined)
  const begin = async (): Promise<void> => {
    setPhase('starting')
    const mine: LiveFigure = { stop }
    claim.current = mine
    if (await claimLiveFigure(mine)) setPhase('live')
    else setPhase('still')
  }
  useEffect(() => {
    if (phase !== 'live') return
    const next = new TrajectoryPlayer(client, { startFrame: index, maxBytes: props.cacheBytes ?? 64 * 1024 * 1024 })
    session.current = { view: undefined, player: next, stopped: undefined }
    setPlayer(next)
    const observer = new IntersectionObserver(entries => { if (entries.at(-1)?.isIntersecting === false) void stop() })
    if (box.current !== null) observer.observe(box.current)
    return () => {
      observer.disconnect()
      next.dispose()
      session.current?.stopped?.()
      session.current = undefined
      claim.current?.done?.()
    }
    // The frame is only where this session starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, client, stop])

  const onStage = useCallback((stage: StageHandle | undefined): void => {
    const live = session.current
    if (live === undefined) return
    if (stage === undefined) live.stopped?.()
    live.view = stage?.view
  }, [])

  // The page keeps scrolling over a live figure; pinching or holding Ctrl zooms the model.
  useEffect(() => {
    const element = box.current
    if (element === null) return
    const onWheel = (event: WheelEvent): void => { if (!event.ctrlKey && !event.metaKey) event.stopPropagation() }
    element.addEventListener('wheel', onWheel, { capture: true, passive: true })
    return () => { element.removeEventListener('wheel', onWheel, { capture: true }) }
  }, [])

  const feed = useMemo<FrameFeed>(() => ({ subscribe: () => () => {}, getSnapshot: () => ({ frame }) }), [frame])
  const { topology } = client.header, name = baseName(props.name ?? client.header.sources[0] ?? ''), total = frameTotal(progress).text
  const live = phase === 'live' && player !== undefined
  const open = (): void => {
    const current = session.current, view = current?.view?.camera ?? camera.current
    onOpenInSidebar?.({ frame: current?.player.getSnapshot().target ?? index, settings, ...(view === undefined ? {} : { camera: view }) })
  }
  return (
    <>
      <div className={css.picture} ref={box} data-live={live || undefined}>
        {live
          ? (
            <>
              <AtomStage player={player} topology={topology} createAtomView={props.createAtomView} settings={settings} theme={theme} background={null} selection={[]} camera={camera.current} insets={insets} onStage={onStage} onUnavailable={() => { setFlat(true); setPhase('still'); setPlayer(undefined) }} />
              <IconButton className={css.stop} label={t.stop3d} onClick={() => { void stop() }}><CloseIcon size={16} /></IconButton>
            </>
          )
          : (
            <>
              {picture !== undefined
                ? <img src={picture} alt="" />
                : frame !== undefined
                  ? <StillCanvas player={feed} topology={topology} settings={settings} theme={theme} insets={insets} />
                  : !failed && <SourceState source={{ status: 'loading', ...(ready ? {} : { bytesRead: progress.bytesRead, bytesTotal: progress.bytesTotal }) }} t={t} onRetry={undefined} onSignIn={undefined} />}
              {!flat && (picture !== undefined || frame !== undefined) && <button type="button" className={css.start} aria-label={`${t.start3d}: ${caption ?? name}`} disabled={phase === 'starting'} onClick={() => { void begin() }}><span><AtomsIcon size={16} />{t.start3d}</span></button>}
            </>
          )}
        {hasTimeline && <div className={css.shelf} ref={shelf}>{live && <Timeline player={player} sources={client.header.sources} t={t} simple />}</div>}
      </div>
      <figcaption>
        <div>
          <p className={css.caption}>{caption ?? name}</p>
          <p className={css.meta}>
            <span>{t.atoms(topology.atomCount)}</span>
            {!live && <span>{t.frameOf(formatCount(index + 1), total)}</span>}
            {machine !== undefined && <span>{machine}</span>}
            {caption !== undefined && <span title={name}>{name}</span>}
          </p>
          {link === 'lost' && <p className={css.warn}>{t.linkLost}</p>}
          {failed && link !== 'lost' && !live && <p className={css.warn}>{t.frameFailed(formatCount(index + 1))}</p>}
          {flat && <p className={css.warn}>{t.noWebgl}</p>}
        </div>
        {onOpenInSidebar !== undefined && <button type="button" className={css.open} onClick={open}><SidebarIcon size={16} />{t.openInSidebar}</button>}
      </figcaption>
    </>
  )
}
