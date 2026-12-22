/**
 * The smallest interatomic distance, periodic images included, in time that grows linearly with the number of atoms.
 *
 * Atoms enter a hashed cell list one by one in random order, and the bins are as wide as the closest distance so far.
 * Atoms already in the list are at least that far apart, so a bin holds only a few of them whatever the density, and
 * every closer neighbour of a new atom is in the bins around it (Khuller and Matias, 1995).
 */
import type { Cell } from '@dsh-slop/workbench-contract'

export interface ClosestPair {
  readonly distance: number
  /** Indices of the two atoms, equal when the closest neighbour of an atom is its own periodic image. */
  readonly atoms: readonly [number, number]
}

type Vector = readonly [number, number, number]

const dot = (a: Vector, b: Vector): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vector, b: Vector): Vector => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const add = (a: Vector, b: Vector, times: number): Vector => [a[0] + b[0] * times, a[1] + b[1] * times, a[2] + b[2] * times]
const scaled = (a: Vector, by: number): Vector => [a[0] * by, a[1] * by, a[2] * by]

/** Bin counts per axis stay small enough for integer hashing. Wider bins than needed cost time, never correctness. */
const MAX_BINS = 1 << 20
/** Keeps pairs that rounding puts just across a bin edge inside the search. */
const SLACK = 1 + 1e-9

/** Undefined for a single atom without periodic images, and for no atoms. */
export function closestPair(positions: Float32Array, cell?: Cell): ClosestPair | undefined {
  const count = positions.length / 3
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i]!)) throw new RangeError(`Atom index ${Math.floor(i / 3)} has the coordinate ${positions[i]}, expected finite numbers`)
  }
  if (count === 0) return undefined
  const lattice = reduced(cell === undefined ? [] : periodicVectors(cell)), axes = completed(lattice)
  const image = shortestVector(lattice)
  let best = image, first = 0, second = 0
  if (count > 1) {
    const space = new Space(positions, axes, lattice.length), order = shuffled(count)
    const start = space.separation(order[0]!, order[1]!)
    if (start < best) { best = start; first = order[0]!; second = order[1]! }
    space.rebuild(best)
    for (let entered = 0; entered < count && best > 0; entered++) {
      const atom = order[entered]!, near = space.nearest(atom, best)
      if (near.distance < best) {
        best = near.distance
        first = atom
        second = near.atom
        // Rebuilding for every small gain would be wasteful; bins up to twice too wide still work.
        if (best < space.width / 2) space.rebuild(best, order.subarray(0, entered))
      }
      space.insert(atom)
    }
  }
  return best === Infinity ? undefined : { distance: best, atoms: first < second ? [first, second] : [second, first] }
}

function periodicVectors({ vectors: v, periodic }: Cell): Vector[] {
  const all: Vector[] = [[v[0], v[1], v[2]], [v[3], v[4], v[5]], [v[6], v[7], v[8]]]
  const chosen = all.filter((_, axis) => periodic[axis])
  const size = chosen.reduce((product, vector) => product * Math.sqrt(dot(vector, vector)), 1)
  const [a, b, c] = chosen
  const measure = a === undefined ? 1 : b === undefined ? size : c === undefined ? Math.sqrt(dot(cross(a, b), cross(a, b))) : Math.abs(dot(a, cross(b, c)))
  if (!Number.isFinite(measure) || measure <= size * 1e-12) throw new RangeError('The periodic cell vectors are zero or linearly dependent, so distances between images are undefined')
  return chosen
}

/** Shorter vectors that span the same lattice, so that a strongly skewed cell needs no more images than any other. */
function reduced(lattice: Vector[]): Vector[] {
  const vectors = [...lattice], total = (): number => vectors.reduce((sum, vector) => sum + dot(vector, vector), 0)
  for (let before = Infinity, now = total(); now < before * (1 - 1e-12); before = now, now = total()) {
    vectors.sort((a, b) => dot(a, a) - dot(b, b))
    const [a, b, c] = vectors
    if (a === undefined || b === undefined) break
    const shorter = add(b, a, -Math.round(dot(a, b) / dot(a, a)))
    if (dot(shorter, shorter) < dot(b, b)) vectors[1] = shorter
    if (c === undefined) continue
    // Nearest lattice points of the first two vectors to the projection of the third.
    const d = vectors[1]!, aa = dot(a, a), ad = dot(a, d), dd = dot(d, d), ac = dot(a, c), dc = dot(d, c), area = aa * dd - ad * ad
    const alongA = Math.round((ac * dd - dc * ad) / area), alongD = Math.round((dc * aa - ac * ad) / area)
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const candidate = add(add(c, a, -alongA - i), d, -alongD - j)
        if (dot(candidate, candidate) < dot(vectors[2]!, vectors[2]!)) vectors[2] = candidate
      }
    }
  }
  return vectors
}

/** Add unit vectors at right angles for the directions without periodicity. */
function completed(lattice: readonly Vector[]): readonly [Vector, Vector, Vector] {
  const [a, b, c] = lattice
  if (a === undefined) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  if (b !== undefined && c !== undefined) return [a, b, c]
  const unit = (vector: Vector): Vector => scaled(vector, 1 / Math.sqrt(dot(vector, vector)))
  if (b !== undefined) return [a, b, unit(cross(a, b))]
  const smallest = [0, 1, 2].reduce((least, axis) => Math.abs(a[axis]!) < Math.abs(a[least]!) ? axis : least)
  const side = unit(cross(a, [smallest === 0 ? 1 : 0, smallest === 1 ? 1 : 0, smallest === 2 ? 1 : 0]))
  return [a, side, unit(cross(a, side))]
}

/** Vectors that give the coordinates along `axes`; the length of each is one over the spacing of the cell's faces. */
function reciprocal([a, b, c]: readonly [Vector, Vector, Vector]): readonly [Vector, Vector, Vector] {
  const volume = dot(a, cross(b, c))
  return [scaled(cross(b, c), 1 / volume), scaled(cross(c, a), 1 / volume), scaled(cross(a, b), 1 / volume)]
}

/** Distance from an atom to its nearest own image. */
function shortestVector(lattice: readonly Vector[]): number {
  if (lattice.length === 0) return Infinity
  const axes = completed(lattice), limit = Math.sqrt(Math.min(...lattice.map(vector => dot(vector, vector))))
  const reach = reciprocal(axes).map((vector, axis) => axis < lattice.length ? Math.floor(limit * SLACK * Math.sqrt(dot(vector, vector))) : 0)
  let best = limit * limit
  for (let i = -reach[0]!; i <= reach[0]!; i++) {
    for (let j = -reach[1]!; j <= reach[1]!; j++) {
      for (let k = -reach[2]!; k <= reach[2]!; k++) {
        if (i === 0 && j === 0 && k === 0) continue
        const vector = add(add(scaled(axes[0], i), axes[1], j), axes[2], k)
        best = Math.min(best, dot(vector, vector))
      }
    }
  }
  return Math.sqrt(best)
}

/** A fixed sequence, so that the same frame always names the same pair. */
function shuffled(count: number): Uint32Array {
  const order = Uint32Array.from({ length: count }, (_, i) => i)
  let state = 0x9E3779B9
  for (let i = count - 1; i > 0; i--) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    const j = Math.floor((state >>> 0) / 2 ** 32 * (i + 1)), held = order[i]!
    order[i] = order[j]!
    order[j] = held
  }
  return order
}

/** Atoms wrapped along the periodic axes, and the cell list over them. The first `periodic` axes repeat. */
class Space {
  /** Bins are at least this wide, except where the whole cell is narrower. */
  width = 0
  /** Cartesian xyz after wrapping. */
  private readonly at: Float64Array
  /** Place along each axis, from 0 to 1. */
  private readonly along: Float64Array
  private readonly axes: readonly [Vector, Vector, Vector]
  private readonly periodic: number
  private readonly size = [0, 0, 0]
  private readonly bins = [1, 1, 1]
  private readonly reach = [0, 0, 0]
  /** Last atom entered under each hash, then the one before it. Bins that share a hash only cost extra distances. */
  private readonly head: Int32Array
  private readonly before: Int32Array

  constructor(positions: Float32Array, axes: readonly [Vector, Vector, Vector], periodic: number) {
    this.axes = axes
    this.periodic = periodic
    const count = positions.length / 3, inverse = reciprocal(axes)
    this.at = Float64Array.from(positions)
    this.along = new Float64Array(positions.length)
    this.head = new Int32Array(2 ** Math.ceil(Math.log2(count * 2)))
    this.before = new Int32Array(count)
    for (let axis = 0; axis < 3; axis++) {
      const [gx, gy, gz] = inverse[axis]!, [ax, ay, az] = axes[axis]!, { at, along } = this
      let low = Infinity, high = -Infinity
      for (let i = 0; i < at.length; i += 3) {
        const place = positions[i]! * gx + positions[i + 1]! * gy + positions[i + 2]! * gz
        if (axis < periodic) {
          const turns = Math.floor(place)
          along[i + axis] = place - turns
          at[i] = at[i]! - turns * ax
          at[i + 1] = at[i + 1]! - turns * ay
          at[i + 2] = at[i + 2]! - turns * az
        } else {
          along[i + axis] = place
          low = Math.min(low, place)
          high = Math.max(high, place)
        }
      }
      if (axis < periodic) { this.size[axis] = 1 / Math.sqrt(gx * gx + gy * gy + gz * gz); continue }
      const extent = this.size[axis] = high - low
      for (let i = axis; i < along.length; i += 3) along[i] = extent === 0 ? 0 : (along[i]! - low) / extent
    }
  }

  /** Distance as stored, without looking for nearer images. */
  separation(a: number, b: number): number {
    const { at } = this
    return Math.sqrt((at[a * 3]! - at[b * 3]!) ** 2 + (at[a * 3 + 1]! - at[b * 3 + 1]!) ** 2 + (at[a * 3 + 2]! - at[b * 3 + 2]!) ** 2)
  }

  rebuild(width: number, atoms: Uint32Array = new Uint32Array(0)): void {
    this.width = width
    for (let axis = 0; axis < 3; axis++) {
      const bins = this.bins[axis] = Math.max(1, Math.min(MAX_BINS, Math.floor(this.size[axis]! / (width * SLACK))))
      const reach = Math.ceil(width * SLACK / (this.size[axis]! / bins))
      this.reach[axis] = axis < this.periodic ? reach : Math.min(reach, bins)
    }
    this.head.fill(-1)
    for (const atom of atoms) this.insert(atom)
  }

  private bin(atom: number, axis: number): number {
    const bins = this.bins[axis]!
    return Math.min(bins - 1, Math.floor(this.along[atom * 3 + axis]! * bins))
  }

  private slot(x: number, y: number, z: number): number {
    const mixed = Math.imul(Math.imul(Math.imul(x, 0x9E3779B1) + y, 0x85EBCA77) + z, 0xC2B2AE3D)
    return (mixed ^ mixed >>> 15) & this.head.length - 1
  }

  insert(atom: number): void {
    const slot = this.slot(this.bin(atom, 0), this.bin(atom, 1), this.bin(atom, 2))
    this.before[atom] = this.head[slot]!
    this.head[slot] = atom
  }

  /** The closest entered atom that is nearer than `limit`, looking at every image within reach. */
  nearest(atom: number, limit: number): { readonly atom: number; readonly distance: number } {
    const { at, head, before, axes: [a, b, c] } = this, [nx, ny, nz] = this.bins as [number, number, number]
    const x = at[atom * 3]!, y = at[atom * 3 + 1]!, z = at[atom * 3 + 2]!
    const [fromX, toX] = this.range(atom, 0), [fromY, toY] = this.range(atom, 1), [fromZ, toZ] = this.range(atom, 2)
    let best = limit * limit, found = -1
    for (let i = fromX; i <= toX; i++) {
      const turnsX = Math.floor(i / nx)
      for (let j = fromY; j <= toY; j++) {
        const turnsY = Math.floor(j / ny)
        for (let k = fromZ; k <= toZ; k++) {
          const turnsZ = Math.floor(k / nz)
          let other = head[this.slot(i - turnsX * nx, j - turnsY * ny, k - turnsZ * nz)]!
          if (other < 0) continue
          const px = x - turnsX * a[0] - turnsY * b[0] - turnsZ * c[0], py = y - turnsX * a[1] - turnsY * b[1] - turnsZ * c[1], pz = z - turnsX * a[2] - turnsY * b[2] - turnsZ * c[2]
          for (; other >= 0; other = before[other]!) {
            const dx = at[other * 3]! - px, dy = at[other * 3 + 1]! - py, dz = at[other * 3 + 2]! - pz, square = dx * dx + dy * dy + dz * dz
            if (square < best) { best = square; found = other }
          }
        }
      }
    }
    return { atom: found, distance: found < 0 ? limit : Math.sqrt(best) }
  }

  private range(atom: number, axis: number): readonly [number, number] {
    const bin = this.bin(atom, axis), reach = this.reach[axis]!
    return axis < this.periodic ? [bin - reach, bin + reach] : [Math.max(0, bin - reach), Math.min(this.bins[axis]! - 1, bin + reach)]
  }
}
