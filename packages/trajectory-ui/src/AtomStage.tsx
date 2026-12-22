import type { AtomPick, AtomView, AtomViewStyle, CameraState, CreateAtomView, Topology, ViewInsets } from '@dsh-slop/workbench-contract'
import { useEffect, useLayoutEffect, useRef, type ReactElement } from 'react'
import { withLabelRoom } from './cell-labels.ts'
import type { TrajectoryPlayer } from './player.ts'
import { useQuality } from './quality.ts'
import { viewStyle, type Theme, type ViewSettings } from './state.ts'
import css from './viewer.module.css'

export interface StageHandle {
  readonly view: AtomView
  /** Centre the model in the uncovered area. */
  fit(): void
  /** Fit again after the layout changed, unless a person placed the camera. */
  refit(): void
  /** Note that a person placed the camera, so resizing leaves it alone. */
  moved(): void
}

export interface AtomStageProps {
  readonly player: TrajectoryPlayer
  readonly topology: Topology
  readonly createAtomView: CreateAtomView
  readonly settings: ViewSettings
  readonly theme: Theme
  readonly background: string | null
  readonly selection: readonly number[]
  readonly camera?: CameraState | undefined
  /** Read when the model is fitted; how much of the canvas floating controls cover. */
  readonly insets?: () => ViewInsets
  readonly onPick?: (pick: AtomPick | null) => void
  /** The running view, then undefined once it is disposed. */
  readonly onStage: (stage: StageHandle | undefined) => void
  readonly onContext?: (state: 'ready' | 'lost') => void
  readonly onUnavailable: () => void
}

const NO_INSETS: ViewInsets = { top: 0, right: 0, bottom: 0, left: 0 }
const reducedMotion = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Hosts one AtomView. Frames go straight from the player to the view, without rendering React.
 * Another player takes over the same view, so the camera stays and the old frame is up until the new one arrives.
 */
export function AtomStage(props: AtomStageProps): ReactElement {
  const { player, createAtomView, settings, theme, background, selection, topology } = props, quality = useQuality()
  const host = useRef<HTMLDivElement>(null), stage = useRef<StageHandle & { draw(): void }>(undefined)
  const latest = useRef({ ...props, quality })
  useLayoutEffect(() => { latest.current = { ...props, quality } })

  useEffect(() => {
    const element = host.current
    if (element === null) return
    const read = (): typeof latest.current => latest.current
    const insets = (): ViewInsets => {
      const covered = read().insets?.() ?? NO_INSETS
      return read().settings.showCell ? withLabelRoom(covered) : covered
    }
    const style = (forTopology: Topology): Partial<AtomViewStyle> => ({ ...viewStyle(read().settings, forTopology, read().theme, read().background), insets: insets(), showAxes: false, quality: read().quality })
    let shownTopology = read().player.getSnapshot().frame?.topology ?? read().topology, view: AtomView
    // A disposed view leaves its canvas unusable, so each view gets its own.
    const canvas = document.createElement('canvas')
    element.prepend(canvas)
    try { view = createAtomView(canvas, style(shownTopology)) } catch {
      canvas.remove()
      read().onUnavailable()
      return
    }
    let placed = false, untouched = read().camera === undefined, width = 0, height = 0, drawn: unknown, down: { readonly x: number; readonly y: number } | undefined, pickToken = 0
    const fit = (animate: boolean): void => {
      view.setStyle({ insets: insets() })
      view.fit({ animate: animate && !reducedMotion() })
      untouched = true
    }
    const place = (): void => {
      if (placed || drawn === undefined || width === 0 || height === 0) return
      placed = true
      const { camera } = read()
      if (camera === undefined) fit(false)
      else view.camera = camera
    }
    const resize = (): void => {
      if (element.clientWidth === width && element.clientHeight === height) return
      width = element.clientWidth; height = element.clientHeight
      if (width === 0 || height === 0) return
      view.resize(width, height, devicePixelRatio)
      view.setStyle({ insets: insets() })
      if (!placed) place()
      else if (untouched) fit(false)
    }
    const draw = (): void => {
      const { frame } = read().player.getSnapshot()
      if (frame === undefined || frame === drawn) return
      const next = frame.topology ?? read().topology
      if (next !== shownTopology) {
        shownTopology = next
        view.setTopology(next)
        view.setStyle({ species: viewStyle(read().settings, next, read().theme, null).species })
      }
      drawn = frame
      view.setFrame(frame)
      place()
    }
    view.setTopology(shownTopology)
    view.setSelection(read().selection)
    resize()
    draw()
    const onZoom = (): void => { if (width > 0 && height > 0) view.resize(width, height, devicePixelRatio) }
    const contacts = new Set<number>(), onEnd = (event: PointerEvent): void => { contacts.delete(event.pointerId) }
    const onDown = (event: PointerEvent): void => { contacts.add(event.pointerId); down = event.isPrimary && event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined }
    // A press that shakes a little is still a pick, not a camera move.
    const slack = (event: PointerEvent): number => event.pointerType === 'touch' ? 9 : 4
    const onMove = (event: PointerEvent): void => {
      if (contacts.has(event.pointerId) && (down === undefined || Math.hypot(event.clientX - down.x, event.clientY - down.y) > slack(event))) untouched = false
    }
    const onUp = (event: PointerEvent): void => {
      const start = down
      onEnd(event)
      down = undefined
      if (start === undefined || !event.isPrimary || Math.hypot(event.clientX - start.x, event.clientY - start.y) > slack(event)) return
      const box = canvas.getBoundingClientRect(), token = ++pickToken
      void view.pick(event.clientX - box.left, event.clientY - box.top).then(hit => { if (token === pickToken) read().onPick?.(hit) }, () => {})
    }
    const onWheel = (): void => { untouched = false }
    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onEnd)
    canvas.addEventListener('wheel', onWheel, { passive: true })
    addEventListener('resize', onZoom)
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    const off = view.on('context', state => { read().onContext?.(state) })
    stage.current = { view, draw, fit: () => { fit(true) }, refit: () => { if (untouched) fit(true) }, moved: () => { untouched = false } }
    read().onStage(stage.current)
    return () => {
      pickToken = -1
      off()
      observer.disconnect()
      removeEventListener('resize', onZoom)
      stage.current = undefined
      view.dispose()
      canvas.remove()
      read().onStage(undefined)
    }
  }, [createAtomView])

  useEffect(() => {
    const draw = (): void => { stage.current?.draw() }
    draw()
    return player.subscribe(draw)
  }, [player])
  useEffect(() => { stage.current?.view.setStyle({ ...viewStyle(settings, topology, theme, background), quality }) }, [settings, topology, theme, background, quality])
  useEffect(() => { stage.current?.view.setSelection(selection) }, [selection])

  return <div className={css.canvas} ref={host} />
}
