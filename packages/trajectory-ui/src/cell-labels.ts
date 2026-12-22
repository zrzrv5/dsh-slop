/** Places the lengths of a, b and c beside the outline of the cell. Plain arithmetic: no layout is read. */
import type { Cell, ViewInsets } from '@dsh-slop/workbench-contract'
import { cellParameters } from './format.ts'
import { cellCorners } from './still.ts'

export interface CellLabel {
  readonly axis: 0 | 1 | 2
  readonly text: string
  /** Centre, in CSS pixels from the top left. */
  readonly x: number
  readonly y: number
  /** Runs up along a steep edge, where the canvas leaves no room beside it. */
  readonly upright: boolean
}
type Point = readonly [number, number]
export interface LabelArea { readonly width: number; readonly height: number; readonly insets?: ViewInsets }

/** Size of the text: 11 px in a monospaced face. */
export const LABEL_FONT = 11
const LETTER = 6.7, LINE = 14
const GAP = 6
/** Kept free below a fitted model, so the lengths there do not meet what covers the canvas. */
const ROOM = LINE
export const withLabelRoom = (insets: ViewInsets): ViewInsets => ({ ...insets, bottom: insets.bottom + ROOM })
export const withoutLabelRoom = (insets: ViewInsets): ViewInsets => ({ ...insets, bottom: Math.max(0, insets.bottom - ROOM) })
/** An edge shorter than this on screen, or this much shorter than it would be face on, is not labelled. */
const SHORTEST = 40, TURNED_AWAY = 0.3
/** Part of the model's size by which another edge must be better placed before a label moves to it. */
const HOLD = 0.15
/** Slant up to which an edge counts as steep: the sine of its angle from the vertical. */
const STEEP = 0.1

const labelText = (axis: number, length: number, unit: string): string => `${'abc'[axis]!} ${length.toFixed(length < 100 ? 2 : 1)}${unit === '' ? '' : ` ${unit}`}`

export class CellLabeler {
  /** The corner where each labelled edge starts, kept while the model turns. */
  readonly #edges: (number | undefined)[] = []

  place(cell: Cell, project: (point: readonly [number, number, number]) => Point | null, { width, height, insets }: LabelArea, unit: string): CellLabel[] {
    const points = cellCorners(cell).map(project), placed: (CellLabel & { readonly half: Point })[] = []
    if (!points.every(point => point !== null)) return placed
    const center = [0, 1].map(k => points.reduce((sum, point) => sum + point[k]!, 0) / 8) as [number, number], { lengths } = cellParameters(cell)
    const edges = ([0, 1, 2] as const).map(axis => {
      const bit = 4 >> axis, options = [0, 1, 2, 3, 4, 5, 6, 7].filter(corner => (corner & bit) === 0).map(corner => {
        const p = points[corner]!, q = points[corner | bit]!, size = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1
        const middle: Point = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], across: Point = [(p[1] - q[1]) / size, (q[0] - p[0]) / size]
        const off = (middle[0] - center[0]) * across[0] + (middle[1] - center[1]) * across[1], side = off < 0 ? -1 : 1
        // The outline runs through the edges furthest from the centre. Opposite ones are equally far, and the lower one reads better.
        return { corner, size, middle, out: [across[0] * side, across[1] * side] as const, off: Math.abs(off), score: Math.abs(off) + 0.1 * (middle[1] - center[1]) }
      })
      const best = options.reduce((a, b) => b.score > a.score ? b : a), held = options.find(({ corner }) => corner === this.#edges[axis])
      const edge = held !== undefined && held.score > best.score - HOLD * Math.max(...options.map(({ off }) => off)) ? held : best
      this.#edges[axis] = edge.corner
      return { axis, edge, scale: lengths[axis] > 0 ? edge.size / lengths[axis] : 0 }
    })
    const largest = Math.max(...edges.map(({ scale }) => scale))
    for (const { axis, edge, scale } of edges) {
      if (edge.size < SHORTEST || scale < TURNED_AWAY * largest) continue
      const text = labelText(axis, lengths[axis], unit), long = text.length * LETTER / 2, [ox, oy] = edge.out
      for (const upright of Math.abs(oy) < STEEP ? [false, true] : [false]) {
        const half: Point = upright ? [LINE / 2, long] : [long, LINE / 2], reach = (upright ? GAP / 2 : GAP) + Math.abs(ox) * half[0] + Math.abs(oy) * half[1]
        const x = edge.middle[0] + ox * reach, y = edge.middle[1] + oy * reach
        const inside = x - half[0] >= (insets?.left ?? 0) && x + half[0] <= width - (insets?.right ?? 0) && y - half[1] >= (insets?.top ?? 0) && y + half[1] <= height - (insets?.bottom ?? 0)
        const free = placed.every(other => Math.abs(other.x - x) > other.half[0] + half[0] || Math.abs(other.y - y) > other.half[1] + half[1])
        if (inside && free) { placed.push({ axis, text, x, y, upright, half }); break }
      }
    }
    return placed
  }
}

/** Shows labels in the three spans of `root`, touching only what changed. */
export function paintLabels(root: HTMLElement, labels: readonly CellLabel[]): void {
  ;[...root.children].forEach((child, axis) => {
    const span = child as HTMLElement, label = labels.find(item => item.axis === axis)
    span.hidden = label === undefined
    if (label === undefined) return
    if (span.textContent !== label.text) span.textContent = label.text
    span.style.transform = `translate(${label.x.toFixed(1)}px, ${label.y.toFixed(1)}px) translate(-50%, -50%)${label.upright ? ' rotate(-90deg)' : ''}`
  })
}
