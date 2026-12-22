import type { Cell } from '@dsh-slop/workbench-contract'
import { describe, expect, it } from 'vitest'
import { add, cellInverse, cellPoint, cellVectors, dot, latticeOf, measureDistance, sub, times, type Vec3 } from '../src/cell.ts'

const cell = (vectors: Cell['vectors'], periodic: Cell['periodic'] = [true, true, true], origin: Cell['origin'] = [0, 0, 0]): Cell => ({ vectors, origin, periodic })
const numbers = (seed: number) => (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }

/** Every image up to `reach` cells away. */
function slowest(a: Vec3, b: Vec3, box: Cell, reach: number): number {
  const vectors = cellVectors(box), span = (k: number): number[] => box.periodic[k] ? Array.from({ length: reach * 2 + 1 }, (_, i) => i - reach) : [0]
  let best = Infinity
  for (const i of span(0)) for (const j of span(1)) for (const k of span(2)) {
    best = Math.min(best, Math.hypot(...add(add(add(sub(b, a), vectors[0], i), vectors[1], j), vectors[2], k)))
  }
  return best
}

describe('measureDistance', () => {
  it('is the plain distance without a cell or periodic axes', () => {
    expect(measureDistance([0, 0, 0], [3, 4, 12])).toBe(13)
    expect(measureDistance([0, 0, 0], [9, 0, 0], cell([10, 0, 0, 0, 10, 0, 0, 0, 10], [false, true, true]))).toBe(9)
  })
  it('crosses periodic faces, also from atoms several cells away', () => {
    const box = cell([10, 0, 0, 0, 10, 0, 0, 0, 10], [true, true, true], [-3, 5, 1])
    expect(measureDistance([0.5, 0, 0], [9.5, 0, 0], box)).toBeCloseTo(1)
    expect(measureDistance([0.5, 0, 0], [-40.5, 30, 0], box)).toBeCloseTo(1)
  })
  it('finds the nearest image where rounding fractions misses it', () => {
    // b leans almost two cells along a, so fractions of the original vectors round to a far image.
    const box = cell([4, 0, 0, 7.6, 1.5, 0, 0, 0, 9]), a: Vec3 = [0, 0, 0], b: Vec3 = [5.684, 0.735, 0]
    const inverse = cellInverse(box)!, rounded = cellVectors(box).reduce<Vec3>((d, vector, k) => add(d, vector, -Math.round(dot(b, inverse[k]!))), b)
    expect(measureDistance(a, b, box)).toBeCloseTo(slowest(a, b, box, 9), 10)
    expect(Math.hypot(...rounded)).toBeGreaterThan(measureDistance(a, b, box) + 0.1)
  })
  it('matches an exhaustive search over random, strongly skewed cells', () => {
    const next = numbers(11)
    for (let trial = 0; trial < 150; trial++) {
      const tilt = (): number => (next() - 0.5) * 12, periodic = [next() > 0.2, next() > 0.2, next() > 0.2] as const
      const box = cell([3 + next() * 3, 0, 0, tilt(), 2 + next() * 4, 0, tilt(), tilt(), 2 + next() * 4], periodic)
      const a: Vec3 = [next() * 9, next() * 9, next() * 9], b: Vec3 = [next() * 9, next() * 9, next() * 9]
      expect(measureDistance(a, b, box), JSON.stringify(box)).toBeCloseTo(slowest(a, b, box, 12), 6)
    }
  }, 30_000)
  it('survives flat, empty and parallel cells', () => {
    expect(measureDistance([0, 0, 0], [9, 0, 5], cell([10, 0, 0, 0, 10, 0, 0, 0, 0]))).toBeCloseTo(Math.hypot(1, 5))
    expect(measureDistance([0, 0, 0], [9, 0, 0], cell([0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(9)
    expect(measureDistance([0, 0, 0], [9, 0, 0], cell([10, 0, 0, 20, 0, 0, 0, 0, 10]))).toBeCloseTo(1)
  })
})

describe('cell geometry', () => {
  it('inverts a triclinic cell and refuses one without volume', () => {
    const box = cell([5, 0, 0, 2, 6, 0, -1, 3, 7], [true, true, true], [1, 2, 3]), point = cellPoint(box, 0.2, 0.7, -0.4), inverse = cellInverse(box)!
    expect(inverse.map(row => dot(row, sub(point, box.origin)))).toEqual([expect.closeTo(0.2), expect.closeTo(0.7), expect.closeTo(-0.4)])
    expect(cellInverse(cell([1, 0, 0, 0, 1, 0, 1, 1, 0]))).toBeNull()
    expect(cellInverse(cell([1, 0, 0, 0, Number.NaN, 0, 0, 0, 1]))).toBeNull()
  })
  it('reduces a sheared cube to its edges and keeps the volume', () => {
    const { basis, dual } = latticeOf(cell([4, 0, 0, 12, 4, 0, -8, 20, 4]))
    expect(basis.map(vector => Math.hypot(...vector))).toEqual([expect.closeTo(4), expect.closeTo(4), expect.closeTo(4)])
    basis.forEach((vector, i) => { dual.forEach((row, j) => { expect(dot(vector, row)).toBeCloseTo(i === j ? 1 : 0) }) })
    expect(times([1, 2, 3], 2)).toEqual([2, 4, 6])
  })
})
