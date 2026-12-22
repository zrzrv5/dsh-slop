import type { Cell, TrajectoryProgress } from '@dsh-slop/workbench-contract'

const grouped = new Intl.NumberFormat('en-US')
export const formatCount = (value: number): string => grouped.format(value)

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  const power = Math.min(4, Math.floor(Math.log10(bytes) / 3)), value = bytes / 1000 ** power
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${['B', 'kB', 'MB', 'GB', 'TB'][power]!}`
}

/** Decimals worth showing when a value may be off by `error` Å. Three when nothing was added in transport. */
export const decimalsFor = (error: number | undefined): number =>
  error === undefined || error <= 0 ? 3 : Math.max(0, Math.min(3, Math.floor(-Math.log10(2 * error))))

/** Two coordinates per axis, each off by up to `tolerance`. */
export const distanceError = (tolerance: number | undefined): number | undefined => tolerance === undefined ? undefined : tolerance * 2 * Math.sqrt(3)

type Vector = readonly [number, number, number]
export function cellVectors(cell: Cell): readonly [Vector, Vector, Vector] {
  const v = cell.vectors
  return [[v[0], v[1], v[2]], [v[3], v[4], v[5]], [v[6], v[7], v[8]]]
}

export function cellParameters(cell: Cell): { readonly lengths: Vector; readonly angles: Vector } {
  const [a, b, c] = cellVectors(cell)
  const angle = (p: Vector, q: Vector): number => {
    const size = Math.hypot(...p) * Math.hypot(...q), dot = p[0] * q[0] + p[1] * q[1] + p[2] * q[2]
    return size === 0 ? 90 : Math.acos(Math.max(-1, Math.min(1, dot / size))) * 180 / Math.PI
  }
  return { lengths: [Math.hypot(...a), Math.hypot(...b), Math.hypot(...c)], angles: [angle(b, c), angle(a, c), angle(a, b)] }
}

/** `89.7 × 89.7 × 89.7 Å` */
export function formatCell(cell: Cell, unit: string): string {
  return `${cellParameters(cell).lengths.map(length => length.toFixed(1)).join(' × ')}${unit === '' ? '' : ` ${unit}`}`
}

export interface FrameTotal {
  /** Frames the timeline spans, never fewer than are indexed. */
  readonly span: number
  readonly text: string
}

/** `301` when exact, `~301` while estimated, `120+` when nothing better is known. */
export function frameTotal(progress: TrajectoryProgress): FrameTotal {
  const { indexedFrames, estimatedFrames, complete, bytesRead, bytesTotal } = progress
  if (complete) return { span: Math.max(1, indexedFrames), text: formatCount(indexedFrames) }
  if (estimatedFrames !== undefined) {
    const span = Math.max(1, indexedFrames, estimatedFrames)
    return { span, text: `~${formatCount(span)}` }
  }
  // Without an estimate the track still shows how much of the file has been read.
  const fraction = bytesTotal > 0 ? Math.min(1, bytesRead / bytesTotal) : 0
  return { span: Math.max(1, fraction > 0 ? Math.ceil(indexedFrames / fraction) : indexedFrames), text: `${formatCount(indexedFrames)}+` }
}

/** Split so CSS can shorten the middle: the start shrinks, the end with its extension stays. */
export function splitName(name: string): readonly [string, string] {
  const tail = Math.min(14, Math.floor(name.length / 2))
  return [name.slice(0, name.length - tail), name.slice(name.length - tail)]
}

export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1) || path
