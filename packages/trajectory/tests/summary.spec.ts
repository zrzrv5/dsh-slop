import { describe, expect, it } from 'vitest'
import type { Cell, Frame, Topology } from '@dsh-slop/workbench-contract'
import { closestPair, type ClosestPair } from '../src/closest-pair.ts'
import { createTrajectoryOpener, summarizeStructure } from '../src/index.ts'
import { random } from './helpers.ts'

type Nine = Cell['vectors']
const cellOf = (vectors: Nine, periodic: Cell['periodic'] = [true, true, true]): Cell => ({ vectors, origin: [0, 0, 0], periodic })
const volume = ([ax, ay, az, bx, by, bz, cx, cy, cz]: Nine): number => ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)

/** Every pair with every image that could matter, in the cell's own vectors: no reduction and no cell list. */
function bruteForce(positions: Float32Array, cell?: Cell): ClosestPair | undefined {
  const count = positions.length / 3, v = cell?.vectors ?? [1, 0, 0, 0, 1, 0, 0, 0, 1], row = (axis: number): number[] => v.slice(axis * 3, axis * 3 + 3)
  const crossed = [0, 1, 2].map(axis => { const a = row((axis + 1) % 3), b = row((axis + 2) % 3); return [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!] })
  // Any distance is an upper bound: here, the shortest periodic vector or the first pair.
  const bound = Math.max(...[0, 1, 2].map(axis => Math.hypot(...row(axis))), 0) + Math.max(...positions.map(Math.abs)) * 4
  const images = [0, 1, 2].map(axis => cell?.periodic[axis] ? Math.min(60, Math.ceil(bound * Math.hypot(...crossed[axis]!) / Math.abs(volume(v as Nine)))) : 0)
  let best = Infinity, atoms: readonly [number, number] = [0, 0]
  for (let i = -images[0]!; i <= images[0]!; i++) for (let j = -images[1]!; j <= images[1]!; j++) for (let k = -images[2]!; k <= images[2]!; k++) {
    const shift = [0, 1, 2].map(axis => i * v[axis]! + j * v[axis + 3]! + k * v[axis + 6]!)
    for (let a = 0; a < count; a++) for (let b = a; b < count; b++) {
      if (a === b && i === 0 && j === 0 && k === 0) continue
      const distance = Math.hypot(positions[b * 3]! - positions[a * 3]! + shift[0]!, positions[b * 3 + 1]! - positions[a * 3 + 1]! + shift[1]!, positions[b * 3 + 2]! - positions[a * 3 + 2]! + shift[2]!)
      if (distance < best) { best = distance; atoms = [a, b] }
    }
  }
  return best === Infinity ? undefined : { distance: best, atoms }
}

function same(positions: Float32Array, cell?: Cell): void {
  const expected = bruteForce(positions, cell), found = closestPair(positions, cell)
  if (expected === undefined) { expect(found).toBeUndefined(); return }
  expect(found!.distance).toBeCloseTo(expected.distance, 9)
  expect(found!.atoms).toEqual(expected.atoms)
}

/** Atoms at random places in the cell. */
function inside(next: () => number, count: number, v: Nine): Float32Array {
  return Float32Array.from(Array.from({ length: count }, () => {
    const s = [next(), next(), next()]
    return [0, 1, 2].map(axis => s[0]! * v[axis]! + s[1]! * v[axis + 3]! + s[2]! * v[axis + 6]!)
  }).flat())
}

describe('closest pair against every pair and image', () => {
  const kinds: Record<string, (next: () => number) => Nine> = {
    orthogonal: next => [2 + next() * 8, 0, 0, 0, 2 + next() * 8, 0, 0, 0, 2 + next() * 8],
    'general triclinic': next => Array.from({ length: 9 }, (_, i) => (next() - 0.5) * 6 + (i % 4 === 0 ? 5 : 0)) as unknown as Nine,
    'strongly skewed': next => [4, 0, 0, (next() - 0.5) * 40, 3, 0, (next() - 0.5) * 40, (next() - 0.5) * 30, 5],
    'thin and wide': next => [30, 0, 0, 12 * next(), 20, 0, 3 * next(), 5 * next(), 1.2],
  }
  it.each(Object.entries(kinds))('%s cells, fully and partly periodic', (_name, make) => {
    const next = random(21)
    for (let round = 0; round < 48; round++) {
      const vectors = make(next)
      if (Math.abs(volume(vectors)) < 5) continue
      const periodic = [(round & 1) === 0, (round & 2) === 0, (round & 4) === 0] as const
      same(inside(next, 1 + round % 9, vectors), cellOf(vectors, periodic))
    }
  })
  it('systems without a cell and with very uneven density', () => {
    const next = random(4)
    for (const count of [2, 3, 50, 400]) {
      same(Float32Array.from({ length: count * 3 }, () => (next() - 0.5) * 30))
      // A dense cluster and one stray atom, which would put the whole cluster in one bin of an even grid.
      const cluster = Float32Array.from({ length: count * 3 }, () => next() * 4)
      cluster[0] = 1e5
      same(cluster)
      same(cluster, cellOf([2e5, 0, 0, 0, 2e5, 0, 0, 0, 2e5]))
    }
  })
  it('atoms on a line or a plane, and atoms stored outside the cell', () => {
    same(Float32Array.from([0, 0, 0, 0, 0, 7, 0, 0, 3]))
    same(Float32Array.from([1, 1, 5, 2, 2, 5, 9, 9, 5]), cellOf([10, 0, 0, 0, 10, 0, 0, 0, 10], [true, true, false]))
    const cell = cellOf([5, 0, 0, 1, 6, 0, 2, 1, 7])
    expect(closestPair(Float32Array.from([0.5, 0, 0, 4.75 + 500, 0, 0]), cell)!.distance).toBeCloseTo(0.75, 3)
  })
})

describe('closest pair, special cases', () => {
  const cube = cellOf([3, 0, 0, 0, 4, 0, 0, 0, 5])
  it('counts own images, coincident atoms and nothing at all', () => {
    expect(closestPair(new Float32Array(3), cube)).toEqual({ distance: 3, atoms: [0, 0] })
    expect(closestPair(new Float32Array(3), cellOf(cube.vectors, [false, false, true]))).toEqual({ distance: 5, atoms: [0, 0] })
    expect(closestPair(new Float32Array(3), cellOf([4, 0, 0, 401, 1, 0, 0, 0, 9]))!.distance).toBeCloseTo(Math.SQRT2, 9)
    expect(closestPair(new Float32Array(3))).toBeUndefined()
    expect(closestPair(new Float32Array())).toBeUndefined()
    expect(closestPair(Float32Array.from([1, 1, 1, 0, 0, 0, 1, 1, 1]), cube)).toEqual({ distance: 0, atoms: [0, 2] })
    // The same place, one cell apart.
    expect(closestPair(Float32Array.from([0, 0, 0, 3, 4, 5]), cube)).toEqual({ distance: 0, atoms: [0, 1] })
    expect(closestPair(new Float32Array(30_000), cube)!.distance).toBe(0)
  })
  it('refuses what has no answer', () => {
    expect(() => closestPair(Float32Array.from([0, 0, Number.NaN]))).toThrow('Atom index 0 has the coordinate NaN')
    expect(() => closestPair(new Float32Array(3), cellOf([1, 0, 0, 2, 0, 0, 0, 0, 1]))).toThrow('linearly dependent')
    // The degenerate direction does not repeat, so it does not matter.
    expect(closestPair(new Float32Array(3), cellOf([1, 0, 0, 0, 1, 0, 0, 0, 0], [true, true, false]))!.distance).toBe(1)
  })
})

describe('summarizeStructure', () => {
  const topology: Topology = { atomCount: 2, species: [{ label: 'Na', element: 'Na' }, { label: 'Cl', element: 'Cl' }], types: Uint16Array.from([0, 1]), ids: Uint32Array.from([7, 40]) }
  const cell = cellOf([4, 0, 0, 2, Math.sqrt(12), 0, 0, 0, 10])
  const frame: Frame = { index: 0, positions: Float32Array.from([0, 0, 0, 0, 0, 2.5]), cell }
  it('measures cell, density, counts and the closest pair', async () => {
    const summary = await summarizeStructure(topology, frame)
    expect(summary).toMatchObject({
      atomCount: 2, species: [{ label: 'Na', element: 'Na', count: 1 }, { label: 'Cl', element: 'Cl', count: 1 }],
      cell: { periodic: [true, true, true] }, minimumDistance: { distance: 2.5, atoms: [0, 1], ids: [7, 40], ownImage: false },
    })
    expect(summary.cell!.lengths[1]).toBeCloseTo(4, 12)
    expect(summary.cell!.angles!.map(angle => Number(angle.toFixed(9)))).toEqual([90, 90, 60])
    expect(summary.cell!.volume).toBeCloseTo(40 * Math.sqrt(12), 9)
    expect(summary.density).toBeCloseTo((22.99 + 35.45) * 1.66053906660 / (40 * Math.sqrt(12)), 9)
    expect(frame.positions.length).toBe(6)
  })
  it('leaves out what it cannot know', async () => {
    const unnamed = { ...topology, species: [{ label: '1' }, { label: 'Cl', element: 'Cl' }] }
    expect(await summarizeStructure(unnamed, frame)).not.toHaveProperty('density')
    expect(await summarizeStructure({ ...unnamed, types: Uint16Array.from([1, 1]) }, frame)).toHaveProperty('density')
    expect(await summarizeStructure(topology, frame, { lengthUnit: 'unknown' })).not.toHaveProperty('density')
    expect(await summarizeStructure(topology, { index: 0, positions: frame.positions })).toEqual({ atomCount: 2, species: expect.any(Array) as unknown, minimumDistance: expect.any(Object) as unknown })
  })
  it('uses the topology of the frame when it has its own, and marks own images', async () => {
    const alone: Frame = { index: 3, positions: new Float32Array(3), cell, topology: { atomCount: 1, species: [{ label: 'Li', element: 'Li' }], types: new Uint16Array(1), ids: Uint32Array.from([9]) } }
    const { species, minimumDistance } = await summarizeStructure(topology, alone)
    expect(species).toEqual([{ label: 'Li', element: 'Li', count: 1 }])
    expect(minimumDistance).toMatchObject({ atoms: [0, 0], ids: [9, 9], ownImage: true })
    expect(minimumDistance!.distance).toBeCloseTo(4, 9)
  })
  it('stops waiting when aborted and passes errors on', async () => {
    const opener = createTrajectoryOpener({ decodeThreads: 1 }), controller = new AbortController()
    const waiting = expect(opener.summarizeStructure(topology, frame, { signal: controller.signal })).rejects.toThrow('gone')
    controller.abort(new Error('gone'))
    await waiting
    await expect(opener.summarizeStructure(topology, { ...frame, positions: new Float32Array(5) })).rejects.toThrow('Expected coordinates and types of 2 atoms')
    await expect(opener.summarizeStructure(topology, { ...frame, cell: cellOf([1, 0, 0, 1, 0, 0, 0, 0, 1]) })).rejects.toThrow('linearly dependent')
    await opener.close()
  })
})
