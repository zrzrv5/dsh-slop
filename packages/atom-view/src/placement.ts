/** Where stored positions are drawn. The atom shaders apply the same rules on the GPU. */
import type { AtomViewStyle, Cell, Representation } from '@dsh-slop/workbench-contract'
import { add, cellCorners, cellInverse, cellVectors, dot, sub, WRAP_EPSILON, type Vec3 } from './cell.ts'

export interface Bounds { readonly low: Vec3; readonly high: Vec3 }

export interface Placement {
  readonly cell: Cell | null
  /** Rows of the inverse cell; null when there is no usable cell. */
  readonly inverse: readonly [Vec3, Vec3, Vec3] | null
  readonly wrap: readonly [boolean, boolean, boolean]
  /** Fraction along the clip axis is `dot(row, p) + offset`. */
  readonly clip: { readonly row: Vec3; readonly offset: number; readonly min: number; readonly max: number } | null
}

/** Null when no coordinate is finite. */
export function boundsOf(positions: Float32Array): Bounds | null {
  let ax = positions[0] ?? NaN, ay = positions[1] ?? NaN, az = positions[2] ?? NaN, bx = ax, by = ay, bz = az
  for (let i = 3; i < positions.length; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!
    if (x < ax) ax = x; else if (x > bx) bx = x
    if (y < ay) ay = y; else if (y > by) by = y
    if (z < az) az = z; else if (z > bz) bz = z
  }
  if ([ax, ay, az, bx, by, bz].every(Number.isFinite)) return { low: [ax, ay, az], high: [bx, by, bz] }
  // Rare: some atom has no usable position. It is not drawn, so measure the others.
  const usable = Array.from({ length: positions.length / 3 }, (_, atom) => storedAt(positions, atom)).filter(point => point.every(Number.isFinite))
  return usable.length === 0 || usable.length === positions.length / 3 ? null : boundsOf(Float32Array.from(usable.flat()))
}

export function placementOf(cell: Cell | undefined, bounds: Bounds, style: Pick<AtomViewStyle, 'wrap' | 'clip'>): Placement {
  const inverse = cell === undefined ? null : cellInverse(cell), usable = inverse === null ? null : cell!
  const wrap = [0, 1, 2].map(k => style.wrap && usable !== null && usable.periodic[k]!) as [boolean, boolean, boolean]
  if (style.clip === null) return { cell: usable, inverse, wrap, clip: null }
  const axis = { a: 0, b: 1, c: 2 }[style.clip.axis]
  // A slice open to a face keeps atoms that stick out of the cell there.
  const min = style.clip.min <= 0 ? -Infinity : style.clip.min, max = style.clip.max >= 1 ? Infinity : style.clip.max
  if (inverse !== null) return { cell: usable, inverse, wrap, clip: { row: inverse[axis]!, offset: -dot(inverse[axis]!, usable!.origin), min, max } }
  const size = Math.max(bounds.high[axis]! - bounds.low[axis]!, 1e-6)
  const row = [0, 0, 0] as [number, number, number]
  row[axis] = 1 / size
  return { cell: usable, inverse, wrap, clip: { row, offset: -bounds.low[axis]! / size, min, max } }
}

/** The drawn position of a stored one. */
export function drawn({ cell, inverse, wrap }: Placement, stored: Vec3): Vec3 {
  if (inverse === null || !wrap.includes(true)) return stored
  const from = sub(stored, cell!.origin), vectors = cellVectors(cell!)
  return vectors.reduce<Vec3>((point, vector, k) => wrap[k] ? add(point, vector, -Math.floor(dot(from, inverse[k]!) + WRAP_EPSILON)) : point, stored)
}

export function clipped({ clip }: Placement, point: Vec3): boolean {
  if (clip === null) return false
  const fraction = dot(clip.row, point) + clip.offset
  return fraction < clip.min || fraction > clip.max
}

export const storedAt = (positions: Float32Array, atom: number): Vec3 => [positions[atom * 3]!, positions[atom * 3 + 1]!, positions[atom * 3 + 2]!]

const boxCorners = ({ low, high }: Bounds): Vec3[] => Array.from({ length: 8 }, (_, i) => [i & 1 ? high[0] : low[0], i & 2 ? high[1] : low[1], i & 4 ? high[2] : low[2]])

/** Corners of everything that may be drawn, for framing. In a cell the atoms' own box follows the cell's axes, which is tighter for tilted cells. */
export function framingPoints(positions: Float32Array, bounds: Bounds, placement: Placement, showCell: boolean): Vec3[] {
  const { cell, inverse, wrap } = placement
  if (cell === null || inverse === null) return boxCorners(bounds)
  if (wrap.every(Boolean)) return cellCorners(cell)
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]
  for (let atom = 0; atom < positions.length / 3; atom++) {
    const from = sub(storedAt(positions, atom), cell.origin)
    for (let k = 0; k < 3; k++) {
      const f = dot(from, inverse[k]!)
      if (f < low[k]!) low[k] = f
      if (f > high[k]!) high[k] = f
    }
  }
  for (let k = 0; k < 3; k++) {
    if (wrap[k]) { low[k] = 0; high[k] = 1 }
    if (showCell) { low[k] = Math.min(0, low[k]!); high[k] = Math.max(1, high[k]!) }
  }
  const [a, b, c] = cellVectors(cell)
  return boxCorners({ low: low as unknown as Vec3, high: high as unknown as Vec3 }).map(([x, y, z]) => add(add(add(cell.origin, a, x), b, y), c, z))
}

/** Sphere around everything drawn, for the depth range. */
export function enclosing(bounds: Bounds, { cell }: Placement, wrapped: boolean, margin: number): { center: Vec3; radius: number } {
  const points = [...(wrapped && cell !== null && cell.periodic.every(Boolean) ? [] : boxCorners(bounds)), ...(cell === null ? [] : cellCorners(cell))]
  const low = [0, 1, 2].map(k => Math.min(...points.map(point => point[k]!))), high = [0, 1, 2].map(k => Math.max(...points.map(point => point[k]!)))
  const center = low.map((value, k) => (value + high[k]!) / 2) as unknown as Vec3
  return { center, radius: Math.max(...points.map(point => Math.hypot(...sub(point, center)))) + margin }
}

/** Atoms shrink to show what the other representations are for. */
export const REPRESENTATION_SCALE: Record<Representation, number> = { spheres: 1, 'ball-and-stick': 0.45, points: 0.5 }
/** Å at `radiusScale` 1. */
export const BOND_RADIUS = 0.11
