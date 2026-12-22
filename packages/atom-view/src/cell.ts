/** Cell geometry in double precision: fractional coordinates, lattice reduction and nearest images. */
import type { Cell, MeasureDistance } from '@dsh-slop/workbench-contract'

export type Vec3 = readonly [number, number, number]

export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const add = (a: Vec3, b: Vec3, scale = 1): Vec3 => [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale]
export const sub = (a: Vec3, b: Vec3): Vec3 => add(a, b, -1)
export const times = (a: Vec3, scale: number): Vec3 => [a[0] * scale, a[1] * scale, a[2] * scale]
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

export const cellVectors = ({ vectors: v }: Cell): readonly [Vec3, Vec3, Vec3] => [[v[0], v[1], v[2]], [v[3], v[4], v[5]], [v[6], v[7], v[8]]]

/** Cartesian point of fractional `(a, b, c)`. */
export function cellPoint(cell: Cell, a: number, b: number, c: number): Vec3 {
  const [x, y, z] = cellVectors(cell)
  return add(add(add(cell.origin, x, a), y, b), z, c)
}

/** The eight corners, bit 0 = a, bit 1 = b, bit 2 = c. */
export const cellCorners = (cell: Cell): Vec3[] => Array.from({ length: 8 }, (_, i) => cellPoint(cell, i & 1, i >> 1 & 1, i >> 2 & 1))

/** Rows that turn `p - origin` into fractional coordinates, or null for a flat, empty or non-finite cell. */
export function cellInverse(cell: Cell): readonly [Vec3, Vec3, Vec3] | null {
  const [a, b, c] = cellVectors(cell), volume = dot(a, cross(b, c))
  const size = Math.sqrt(dot(a, a) * dot(b, b) * dot(c, c))
  if (!(Math.abs(volume) > size * 1e-9) || !Number.isFinite(volume)) return null
  return [times(cross(b, c), 1 / volume), times(cross(c, a), 1 / volume), times(cross(a, b), 1 / volume)]
}

/** Keeps an atom sitting on the lower face from jumping to the upper one through rounding. The shaders use the same value. */
export const WRAP_EPSILON = 1e-5

/** The periodic part of a cell as a Minkowski-reduced basis with its dual, so rounding `dual · d` lands next to the nearest image. */
export interface Lattice { readonly basis: readonly Vec3[]; readonly dual: readonly Vec3[] }

function dualOf([a, b, c]: readonly Vec3[]): Vec3[] {
  if (a === undefined) return []
  if (b === undefined) return [times(a, 1 / dot(a, a))]
  if (c === undefined) {
    const n = cross(a, b), area = dot(n, n)
    return [times(cross(b, n), 1 / area), times(cross(n, a), 1 / area)]
  }
  const volume = dot(a, cross(b, c))
  return [times(cross(b, c), 1 / volume), times(cross(c, a), 1 / volume), times(cross(a, b), 1 / volume)]
}

/**
 * Nearest image of `d`. Rounding alone can miss it in a skewed cell, so descend through the 26 neighbours until none is shorter.
 * For a Minkowski-reduced basis those neighbours include every Voronoi-relevant vector, which makes the local minimum the global one.
 */
export function minimumImage(d: Vec3, { basis, dual }: Lattice): Vec3 {
  let best = d
  basis.forEach((vector, k) => { best = add(best, vector, -Math.round(dot(d, dual[k]!))) })
  const steps = basis.reduce<Vec3[]>((sums, vector) => sums.flatMap(sum => [sum, add(sum, vector), sub(sum, vector)]), [[0, 0, 0]])
  for (;;) {
    let length = dot(best, best) * (1 - 1e-12), next: Vec3 | null = null
    for (const step of steps) {
      const image = add(best, step), size = dot(image, image)
      if (size < length) { length = size; next = image }
    }
    if (next === null) return best
    best = next
  }
}

export function latticeOf(cell: Cell): Lattice {
  const real = (vector: Vec3): boolean => dot(vector, vector) > 1e-12 && Number.isFinite(dot(vector, vector))
  let basis = cellVectors(cell).filter((vector, k) => cell.periodic[k] && real(vector))
  // Semaev's reduction: replace any vector that the lattice of the shorter ones can still shorten.
  for (let changed = true; changed;) {
    changed = false
    basis = basis.filter(real).sort((a, b) => dot(a, a) - dot(b, b))
    for (let k = 1; k < basis.length && !changed; k++) {
      const others = basis.slice(0, k), reduced = minimumImage(basis[k]!, { basis: others, dual: dualOf(others) })
      if (dot(reduced, reduced) < dot(basis[k]!, basis[k]!) * (1 - 1e-9)) { basis[k] = reduced; changed = true }
    }
  }
  return { basis, dual: dualOf(basis) }
}

/** Half the shortest distance between lattice planes: rounding is exact for anything shorter. */
export const roundingLimit = ({ dual }: Lattice): number => Math.min(...dual.map(row => 0.5 / Math.sqrt(dot(row, row))))

export const measureDistance: MeasureDistance = (a, b, cell) =>
  Math.hypot(...(cell === undefined ? sub(b, a) : minimumImage(sub(b, a), latticeOf(cell))))
