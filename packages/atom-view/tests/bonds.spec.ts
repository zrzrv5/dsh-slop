import type { Cell } from '@dsh-slop/workbench-contract'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BondFinder, findBonds, searchBonds, type BondInput, type BondList } from '../src/bonds.ts'
import { add, cellInverse, cellVectors, sub, WRAP_EPSILON, type Vec3 } from '../src/cell.ts'
import { drawn, placementOf, storedAt } from '../src/placement.ts'

const input = (atoms: readonly Vec3[], cell: Cell | null, options: Partial<BondInput> = {}): BondInput => ({
  positions: Float32Array.from(atoms.flat()), types: new Uint16Array(atoms.length), radii: Float32Array.of(0.5), apart: Uint8Array.of(0), factor: 1.2, wrap: false, epsilon: WRAP_EPSILON,
  cell: cell === null ? null : { vectors: cell.vectors, inverse: cellInverse(cell)!.flat(), origin: cell.origin, periodic: cell.periodic }, ...options,
})
const cube = (edge: number, periodic: Cell['periodic'] = [true, true, true]): Cell => ({ vectors: [edge, 0, 0, 0, edge, 0, 0, 0, edge], origin: [0, 0, 0], periodic })
const length = (bonds: BondList, index: number, { positions }: BondInput, cell: Cell): number => {
  const [i, j] = [bonds.atoms[index * 2]!, bonds.atoms[index * 2 + 1]!]
  let d = sub(storedAt(positions, j), storedAt(positions, i))
  cellVectors(cell).forEach((vector, k) => { d = add(d, vector, bonds.images[index * 4 + k]!) })
  return Math.hypot(...d)
}

describe('findBonds', () => {
  it('joins close atoms and nothing else, with or without a cell', () => {
    const atoms: Vec3[] = [[1, 1, 1], [2.1, 1, 1], [3.5, 1, 1]]
    for (const cell of [null, cube(20)]) {
      const bonds = findBonds(input(atoms, cell))
      expect(bonds.count).toBe(1)
      expect([...bonds.atoms]).toEqual([0, 1])
      expect([...bonds.images]).toEqual([0, 0, 0, 0])
    }
  })
  it('cuts a bond through a periodic face into two halves, and leaves an open face alone', () => {
    const atoms: Vec3[] = [[0.3, 5, 5], [9.6, 5, 5]]
    const bonds = findBonds(input(atoms, cube(10)))
    expect(bonds.count).toBe(2)
    expect([bonds.images[3], bonds.images[7]]).toEqual([1, 1])
    for (const index of [0, 1]) expect(length(bonds, index, input(atoms, cube(10)), cube(10))).toBeCloseTo(0.7, 5)
    expect(findBonds(input(atoms, cube(10, [false, true, true]))).count).toBe(0)
  })
  it('draws a bond whole when wrapping brings its atoms together', () => {
    // One atom has drifted out of the cell; stored positions are an edge apart.
    const atoms: Vec3[] = [[9.5, 5, 5], [0.5 - 10, 5, 5], [0.2 + 10, 7, 7], [0.9, 7, 7]], cell = cube(10)
    const apart = findBonds(input(atoms, cell)), wrapped = findBonds(input(atoms, cell, { wrap: true }))
    expect(apart.count).toBe(4)
    expect(wrapped.count).toBe(3)
    const placement = placementOf(cell, { low: [0, 0, 0], high: [10, 10, 10] }, { wrap: true, clip: null })
    for (let index = 0; index < wrapped.count; index++) {
      const [i, j] = [wrapped.atoms[index * 2]!, wrapped.atoms[index * 2 + 1]!], positions = Float32Array.from(atoms.flat())
      const gap = Math.hypot(...sub(drawn(placement, storedAt(positions, i)), drawn(placement, storedAt(positions, j))))
      expect(gap < 1.2).toBe(wrapped.images[index * 4 + 3] === 0)
      expect(length(wrapped, index, input(atoms, cell), cell)).toBeLessThan(1.2)
    }
  })
  it('bonds one atom to its own images in a cell smaller than the bond', () => {
    const cell = cube(1.1), bonds = findBonds(input([[0, 0, 0]], cell))
    expect(bonds.count).toBe(6)
    expect(new Set(Array.from({ length: 6 }, (_, i) => [...bonds.images.subarray(i * 4, i * 4 + 3)].join())).size).toBe(6)
  })
  it('matches an exhaustive search in a skewed cell with partial periodicity', () => {
    let seed = 5
    const next = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
    const cell: Cell = { vectors: [6, 0, 0, 4.5, 5, 0, -3, 4, 6], origin: [1, -2, 3], periodic: [true, true, false] }
    const atoms = Array.from({ length: 160 }, (): Vec3 => [next() * 20 - 7, next() * 14 - 5, next() * 7 + 3]), run = input(atoms, cell), bonds = findBonds(run)
    const found = new Set<string>(), expected = new Set<string>(), [a, b] = cellVectors(cell)
    for (let index = 0; index < bonds.count; index++) {
      expect(length(bonds, index, run, cell)).toBeLessThanOrEqual(1.2 + 1e-5)
      found.add([...bonds.atoms.subarray(index * 2, index * 2 + 2), ...bonds.images.subarray(index * 4, index * 4 + 3)].join())
    }
    for (let i = 0; i < atoms.length; i++) for (let j = 0; j < atoms.length; j++) for (let x = -12; x <= 12; x++) for (let y = -9; y <= 9; y++) {
      const size = Math.hypot(...add(add(sub(atoms[j]!, atoms[i]!), a, x), b, y))
      if (size > 0.1 && size <= 1.2 && !(i > j && x === 0 && y === 0) && !(i === j && x === 0 && y === 0)) expected.add([i, j, x, y, 0].join())
    }
    // An uncut bond is listed from one end only, and that end may be either.
    for (const key of expected) {
      const [i, j, x, y] = key.split(',').map(Number) as [number, number, number, number]
      expect(found.has(key) || (x === 0 && y === 0 && found.has([j, i, 0, 0, 0].join())), key).toBe(true)
    }
    expect(found.size).toBe(expected.size)
  })
  it('ignores species without a radius, metal pairs in a salt, and overlapping atoms', () => {
    const atoms: Vec3[] = [[1, 1, 1], [2, 1, 1], [2, 2, 1], [2, 2, 1]], types = Uint16Array.of(0, 0, 1, 1)
    expect(findBonds({ ...input(atoms, null), types, radii: Float32Array.of(0.5, 0) }).count).toBe(1)
    expect(findBonds({ ...input(atoms, null), types, radii: Float32Array.of(0.5, 0.5), apart: Uint8Array.of(1, 0) }).count).toBe(2)
    expect(findBonds(input([], cube(5))).count).toBe(0)
  })
  it('stays correct as standalone source, which is how the worker runs it', () => {
    const search = new Function(`return ${searchBonds.toString()}`)() as typeof searchBonds, run = search(input([[1, 1, 1], [2, 1, 1]], cube(9)))
    let step = run.next()
    while (!step.done) step = run.next()
    expect(step.value.count).toBe(1)
  })
})

describe('BondFinder', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const chain = (atoms: number): BondInput => input(Array.from({ length: atoms }, (_, i): Vec3 => [i, 0, 0]), null)

  it('continues on the main thread without workers and finishes with the latest request', async () => {
    vi.stubGlobal('Worker', class { constructor() { throw new Error('blocked') } })
    const counts: number[] = [], finder = new BondFinder(bonds => { counts.push(bonds.count) })
    finder.request(chain(80_000)); finder.request(chain(6000)); finder.request(chain(7000))
    await finder.settled()
    expect(counts).toEqual([79_999, 6999])
  })
  it('answers small systems at once and drops a cancelled search', async () => {
    vi.stubGlobal('Worker', undefined)
    const counts: number[] = [], finder = new BondFinder(bonds => { counts.push(bonds.count) })
    finder.request(chain(100))
    expect(counts).toEqual([99])
    finder.request(chain(80_000)); finder.cancel()
    await finder.settled()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(counts).toEqual([99])
  })
})
