import type { Cell } from '@dsh-slop/workbench-contract'
import { describe, expect, it } from 'vitest'
import { cellPoint, type Vec3 } from '../src/cell.ts'
import { boundsOf, clipped, drawn, enclosing, framingPoints, placementOf } from '../src/placement.ts'
import { jitter } from '../src/pipeline.ts'
import { Governor } from '../src/quality.ts'
import { DEFAULT_STYLE, mergeStyle, speciesStyles } from '../src/style.ts'

const tilted: Cell = { vectors: [10, 0, 0, 4, 8, 0, -3, 2, 6], origin: [5, 5, 5], periodic: [true, true, false] }
const bounds = { low: [0, 0, 0] as Vec3, high: [10, 20, 40] as Vec3 }

describe('placement', () => {
  it('wraps along periodic axes only', () => {
    const placement = placementOf(tilted, bounds, { wrap: true, clip: null })
    const close = (point: Vec3) => point.map(value => expect.closeTo(value, 5))
    expect(drawn(placement, cellPoint(tilted, 2.25, -0.25, 1.5))).toEqual(close(cellPoint(tilted, 0.25, 0.75, 1.5)))
    expect(drawn(placementOf(tilted, bounds, { wrap: false, clip: null }), [99, 0, 0])).toEqual([99, 0, 0])
  })
  it('keeps an atom on the lower face there despite rounding', () => {
    const placement = placementOf(tilted, bounds, { wrap: true, clip: null }), face = cellPoint(tilted, -1e-7, 0.5, 0.5)
    expect(drawn(placement, face)).toEqual(face)
  })
  it('clips by cell fraction, and an end at 0 or 1 is open', () => {
    const placement = placementOf(tilted, bounds, { wrap: false, clip: { axis: 'b', min: 0, max: 0.5 } })
    expect(clipped(placement, cellPoint(tilted, 0.9, 0.49, 0.1))).toBe(false)
    expect(clipped(placement, cellPoint(tilted, 0.1, 0.51, 0.9))).toBe(true)
    expect(clipped(placement, cellPoint(tilted, 0.1, -0.2, 0.9))).toBe(false)
  })
  it('clips by bounds without a usable cell', () => {
    for (const cell of [undefined, { ...tilted, vectors: [1, 0, 0, 0, 1, 0, 0, 0, 0] as const }]) {
      const placement = placementOf(cell, bounds, { wrap: true, clip: { axis: 'c', min: 0.25, max: 0.5 } })
      expect([5, 15, 25].map(z => clipped(placement, [1, 1, z]))).toEqual([true, false, true])
      expect(drawn(placement, [-50, 0, 0])).toEqual([-50, 0, 0])
    }
  })
  it('measures bounds around unusable coordinates', () => {
    expect(boundsOf(Float32Array.of(Number.NaN, 0, 0, 1, 2, 3, -1, 5, 0))).toEqual({ low: [-1, 2, 0], high: [1, 5, 3] })
    expect(boundsOf(new Float32Array(0))).toBeNull()
    expect(boundsOf(Float32Array.of(Number.NaN, 1, 2))).toBeNull()
  })
  it('frames atoms along the cell axes and includes the cell only when it is shown', () => {
    const atoms = Float32Array.from([cellPoint(tilted, 0.2, 0.2, 0.4), cellPoint(tilted, 0.6, 0.3, 0.5)].flat()), box = boundsOf(atoms)!, placement = placementOf(tilted, box, { wrap: false, clip: null })
    const span = (points: readonly Vec3[]): number => Math.max(...points.map(([, , z]) => z)) - Math.min(...points.map(([, , z]) => z))
    expect(span(framingPoints(atoms, box, placement, false))).toBeCloseTo(0.6, 4)
    expect(span(framingPoints(atoms, box, placement, true))).toBeCloseTo(6, 4)
  })
  it('encloses atoms that left the cell', () => {
    const { center, radius } = enclosing({ low: [0, 0, 0], high: [200, 1, 1] }, placementOf(tilted, bounds, { wrap: false, clip: null }), false, 1)
    expect(Math.hypot(200 - center[0], center[1], center[2])).toBeLessThanOrEqual(radius)
  })
})

describe('style', () => {
  it('fills in elements it is not told about and ignores undefined', () => {
    const topology = { atomCount: 0, types: new Uint16Array(0), species: [{ label: 'O', element: 'O' }, { label: '2' }] }
    const style = mergeStyle(DEFAULT_STYLE, { species: [{ color: '#123456', radius: 2, visible: false }], theme: undefined } as never)
    expect(speciesStyles(style, topology)).toEqual([{ color: '#123456', radius: 2, visible: false }, { color: expect.stringMatching(/^#[0-9a-f]{6}$/), radius: expect.any(Number), visible: true }])
    expect(style.theme).toBe('light')
  })
  it('rejects values it cannot draw', () => {
    expect(() => mergeStyle(DEFAULT_STYLE, { background: 'red' })).toThrow(RangeError)
    expect(() => mergeStyle(DEFAULT_STYLE, { radiusScale: Number.NaN })).toThrow(RangeError)
  })
})

describe('quality', () => {
  const run = (governor: Governor, frames: number, gpu: number, interval: number): number => {
    for (let i = 0; i < frames; i++) governor.recordMoving(gpu, interval)
    return governor.moving('auto', 2).scale
  }
  it('lowers resolution only when the GPU causes late frames', () => {
    expect(run(new Governor(), 200, 15, 16.7)).toBe(1)
    expect(run(new Governor(), 200, 8, 41)).toBe(1)
    expect(run(new Governor(), 60, 60, 62)).toBe(0.45)
  })
  it('tries more detail again, less often each time it fails', () => {
    const governor = new Governor()
    run(governor, 60, 60, 62)
    const attempts: number[] = []
    for (let frame = 0, last = 0.45; frame < 2000; frame++) {
      const scale = run(governor, 1, last > 0.45 ? 40 : 10, last > 0.45 ? 42 : 16.7)
      if (scale > last) attempts.push(frame)
      last = scale
    }
    expect(attempts.length).toBeGreaterThan(2)
    expect(attempts.at(-1)! - attempts.at(-2)!).toBeGreaterThan(attempts[1]! - attempts[0]!)
  })
  it('obeys an explicit choice', () => {
    const governor = new Governor()
    run(governor, 60, 60, 62)
    expect(governor.moving('high', 2).scale).toBe(1)
    expect(governor.moving('fast', 2).scale).toBe(0.5)
  })
  it('spreads sub-pixel samples evenly around the centre', () => {
    const points = Array.from({ length: 16 }, (_, i) => jitter(i))
    for (const axis of [0, 1] as const) {
      expect(Math.max(...points.map(point => Math.abs(point[axis])))).toBeLessThanOrEqual(0.5)
      expect(Math.abs(points.reduce((sum, point) => sum + point[axis], 0) / 16)).toBeLessThan(0.1)
    }
  })
})
