import type { CameraState, Frame, Topology, ViewInsets } from '@dsh-slop/workbench-contract'
import { useEffect, useRef, type ReactElement } from 'react'
import { CellLabeler, paintLabels } from './cell-labels.ts'
import { LabelSpans } from './overlays.tsx'
import { drawStill, fitProjection, largestRadius } from './still.ts'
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
  readonly unit: string
  /** Only its direction counts; the model is fitted either way. */
  readonly camera?: CameraState | undefined
  readonly insets?: () => ViewInsets
}

/** Room around the model for the lengths of the cell, or just to stay clear of the frame. */
const AROUND = 6, LABELS = 16

/** Draws the current frame without WebGL, as large as fits. */
export function StillCanvas({ player, topology, settings, theme, unit, camera, insets }: StillCanvasProps): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = host.current, canvas = element?.querySelector('canvas'), context = canvas?.getContext('2d'), names = element?.querySelector('div')
    if (element == null || canvas == null || context == null || names == null) return
    const labeler = new CellLabeler()
    let queued: number | undefined, drawn = player.getSnapshot().frame
    const draw = (): void => {
      queued = undefined
      const { frame } = player.getSnapshot(), ratio = Math.max(2, devicePixelRatio), edge = insets?.() ?? { top: 0, right: 0, bottom: 0, left: 0 }
      const { clientWidth, clientHeight } = element, width = Math.round(clientWidth * ratio), height = Math.round(clientHeight * ratio)
      if (frame === undefined || width === 0 || height === 0) return
      drawn = frame
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
      const shown = frame.topology ?? topology, style = viewStyle(settings, shown, theme, null), image = context.createImageData(width, height), { cell } = frame
      const top = edge.top + AROUND, bottom = edge.bottom + (settings.showCell && cell !== undefined ? LABELS : AROUND), least = 80 * ratio
      const free = [Math.max(least, width - (edge.left + edge.right + AROUND * 2) * ratio), Math.max(least, height - (top + bottom) * ratio)] as const
      const eye = camera === undefined ? undefined : [0, 1, 2].map(k => camera.position[k]! - camera.target[k]!) as [number, number, number]
      const view = fitProjection(frame, ...free, largestRadius(style), eye, camera?.up)
      const shift = (bottom - top) * ratio / 2 / view.scale, slide = (edge.right - edge.left) * ratio / 2 / view.scale
      const target = [0, 1, 2].map(axis => view.target[axis]! - view.up[axis]! * shift + view.right[axis]! * slide) as [number, number, number]
      drawStill(image, frame, shown, style, { ...view, target })
      context.putImageData(image, 0, 0)
      const along = (axis: readonly number[], point: readonly number[]): number => axis.reduce((sum, value, k) => sum + value * (point[k]! - target[k]!), 0) * view.scale / ratio
      paintLabels(names, cell === undefined || !settings.showCell ? []
        : labeler.place(cell, point => [clientWidth / 2 + along(view.right, point), clientHeight / 2 - along(view.up, point)], { width: clientWidth, height: clientHeight, insets: edge }, unit))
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
  }, [player, topology, settings, theme, unit, camera, insets])
  return <div className={css.canvas} ref={host}><canvas /><LabelSpans /></div>
}
