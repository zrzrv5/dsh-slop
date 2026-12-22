import type { Frame, Topology, ViewInsets } from '@dsh-slop/workbench-contract'
import { useEffect, useRef, type ReactElement } from 'react'
import { drawStill, fitProjection } from './still.ts'
import { viewStyle, type Theme, type ViewSettings } from './state.ts'
import css from './viewer.module.css'

/** Anything that has a frame to draw; the player is one. */
export interface FrameFeed {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => { readonly frame: Frame | undefined }
}

export interface StillCanvasProps {
  readonly player: FrameFeed
  readonly topology: Topology
  readonly settings: ViewSettings
  readonly theme: Theme
  readonly insets?: () => ViewInsets
}

/** Draws the current frame without WebGL, seen from a fixed direction. */
export function StillCanvas({ player, topology, settings, theme, insets }: StillCanvasProps): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = host.current, canvas = element?.querySelector('canvas'), context = canvas?.getContext('2d')
    if (element == null || canvas == null || context == null) return
    const style = viewStyle(settings, topology, theme, null)
    let queued: number | undefined, drawn = player.getSnapshot().frame
    const draw = (): void => {
      queued = undefined
      const { frame } = player.getSnapshot(), ratio = Math.max(2, devicePixelRatio), edge = insets?.() ?? { top: 0, right: 0, bottom: 0, left: 0 }
      const width = Math.round(element.clientWidth * ratio), height = Math.round(element.clientHeight * ratio)
      if (frame === undefined || width === 0 || height === 0) return
      drawn = frame
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
      const own = frame.topology, image = context.createImageData(width, height)
      const free = Math.max(80 * ratio, height - (edge.top + edge.bottom) * ratio), view = fitProjection(frame, Math.max(80 * ratio, width - (edge.left + edge.right) * ratio), free)
      const shift = (edge.bottom - edge.top) * ratio / 2 / view.scale, slide = (edge.right - edge.left) * ratio / 2 / view.scale
      const target = [0, 1, 2].map(axis => view.target[axis]! - view.up[axis]! * shift + view.right[axis]! * slide) as [number, number, number]
      drawStill(image, frame, own ?? topology, own === undefined ? style : viewStyle(settings, own, theme, null), { ...view, target })
      context.putImageData(image, 0, 0)
    }
    const later = (): void => { queued ??= requestAnimationFrame(draw) }
    draw()
    const off = player.subscribe(() => { if (player.getSnapshot().frame !== drawn) later() }), observer = new ResizeObserver(later)
    observer.observe(element)
    return () => {
      off()
      observer.disconnect()
      if (queued !== undefined) cancelAnimationFrame(queued)
    }
  }, [player, topology, settings, theme, insets])
  return <div className={css.canvas} ref={host}><canvas /></div>
}
