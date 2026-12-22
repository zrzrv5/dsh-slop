import type { CameraState, ViewInsets } from '@dsh-slop/workbench-contract'
import { Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { between, CameraRig, cameraAxes, distanceOf, fitTo, halfExtent, isCameraState, lookFrom, orbit, pan, zoomAt } from '../src/camera.ts'
import { sub, type Vec3 } from '../src/cell.ts'

const viewport = { width: 900, height: 600 }, none: ViewInsets = { top: 0, right: 0, bottom: 0, left: 0 }
const state = (projection: CameraState['projection'] = 'orthographic'): CameraState => lookFrom({ position: [0, -40, 0], target: [1, 2, 3], up: [0, 0, 1], zoom: 1, projection }, 'iso')
const corners: Vec3[] = Array.from({ length: 8 }, (_, i) => [i & 1 ? 30 : 0, i & 2 ? 12 : 0, i & 4 ? 20 : 0])

/** CSS pixels through the real three.js camera. */
function screen(camera: CameraState, point: Vec3, size = viewport): [number, number] {
  const p = new Vector3(...point).project(new CameraRig().update(camera, size, [15, 6, 10], 60))
  return [(p.x + 1) / 2 * size.width, (1 - p.y) / 2 * size.height]
}

describe('camera', () => {
  it.each(['orthographic', 'perspective'] as const)('zooms %s towards the pointer without moving what is under it', projection => {
    const before = state(projection), { right, up } = cameraAxes(before), pointer = [640, 170] as const
    const scale = halfExtent(before) * 2 / 600, x = (pointer[0] - 450) * scale, y = (300 - pointer[1]) * scale
    const under = before.target.map((value, k) => value + right[k]! * x + up[k]! * y) as unknown as Vec3
    expect(screen(before, under)).toEqual([expect.closeTo(pointer[0], 3), expect.closeTo(pointer[1], 3)])
    const after = zoomAt(before, 1.7, ...pointer, viewport)
    expect(screen(after, under)).toEqual([expect.closeTo(pointer[0], 3), expect.closeTo(pointer[1], 3)])
    expect(halfExtent(before) / halfExtent(after)).toBeCloseTo(1.7)
  })
  it('stops zooming at both ends', () => {
    for (const projection of ['orthographic', 'perspective'] as const) {
      expect(halfExtent(zoomAt(state(projection), 1e12, 0, 0, viewport))).toBeCloseTo(0.5)
      expect(halfExtent(zoomAt(state(projection), 1e-12, 0, 0, viewport))).toBeCloseTo(1e6, 0)
    }
  })
  it('pans by exactly the dragged pixels', () => {
    const before = state(), [x, y] = screen(before, [1, 2, 3])
    expect(screen(pan(before, 33, -12, viewport), [1, 2, 3])).toEqual([expect.closeTo(x + 33, 3), expect.closeTo(y - 12, 3)])
  })
  it('orbits about z without rolling, keeps the distance, and passes over the pole', () => {
    let camera = state()
    for (let i = 0; i < 40; i++) camera = orbit(camera, 0.13, 0.11)
    expect(distanceOf(camera)).toBeCloseTo(distanceOf(state()))
    expect(cameraAxes(camera).right[2]).toBeCloseTo(0)
    expect(isCameraState(camera)).toBe(true)
    // Dragging down raises the camera and so shows more of the top.
    expect(orbit(state(), 0, 0.1).position[2]).toBeGreaterThan(state().position[2])
  })
  it('shows the same size in both projections and never crops when the canvas narrows', () => {
    expect(halfExtent(state('perspective'))).toBe(halfExtent(state()))
    const fitted = fitTo(state(), corners, 1, { width: 500, height: 500 }, none), narrow = { width: 200, height: 500 }
    for (const corner of corners) { const [x] = screen(fitted, corner, narrow); expect(x).toBeGreaterThan(0); expect(x).toBeLessThan(200) }
  })
  it.each(['orthographic', 'perspective'] as const)('fits %s snugly into the area that controls leave free', projection => {
    const insets = { top: 20, right: 260, bottom: 90, left: 0 }, fitted = fitTo(state(projection), corners, 0.001, viewport, insets)
    const points = corners.map(corner => screen(fitted, corner)), xs = points.map(([x]) => x), ys = points.map(([, y]) => y)
    expect(Math.min(...xs)).toBeGreaterThan(0); expect(Math.max(...xs)).toBeLessThan(640)
    expect(Math.min(...ys)).toBeGreaterThan(20); expect(Math.max(...ys)).toBeLessThan(510)
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(320, 0)
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(265, 0)
    expect(Math.max((Math.max(...xs) - Math.min(...xs)) / 640, (Math.max(...ys) - Math.min(...ys)) / 490)).toBeGreaterThan(0.82)
  })
  it('uses the whole canvas when controls leave nothing, and fits one atom', () => {
    expect(fitTo(state(), corners, 1, viewport, { top: 400, right: 0, bottom: 300, left: 0 })).toEqual(fitTo(state(), corners, 1, viewport, none))
    const single = fitTo(state('perspective'), [[5, 5, 5]], 1, viewport, none)
    expect(isCameraState(single)).toBe(true)
    expect(screen(single, [5, 5, 5])).toEqual([expect.closeTo(450), expect.closeTo(300)])
  })
  it('looks along axes with a readable up direction', () => {
    const along = (direction: Parameters<typeof lookFrom>[1]) => cameraAxes(lookFrom(state(), direction))
    const close = (v: Vec3) => v.map(value => expect.closeTo(value))
    expect(along('x')).toMatchObject({ back: close([1, 0, 0]), up: close([0, 0, 1]), right: close([0, 1, 0]) })
    expect(along('-y')).toMatchObject({ back: close([0, -1, 0]), up: close([0, 0, 1]), right: close([1, 0, 0]) })
    expect(along('z')).toMatchObject({ back: close([0, 0, 1]), up: close([0, 1, 0]), right: close([1, 0, 0]) })
  })
  it('moves between opposite views without passing through the target', () => {
    const from = lookFrom(state(), 'x'), to = lookFrom(state(), '-x')
    for (const t of [0, 0.25, 0.5, 0.75]) expect(distanceOf(between(from, to, t))).toBeCloseTo(distanceOf(from))
    expect(between(from, to, 1)).toBe(to)
    expect(Math.hypot(...sub(between(from, to, 0).position, from.position))).toBeCloseTo(0)
  })
  it('refuses states that cannot be drawn', () => {
    expect(isCameraState({ ...state(), zoom: 0 })).toBe(false)
    expect(isCameraState({ ...state(), position: state().target })).toBe(false)
    expect(isCameraState({ ...state(), up: [0, Number.NaN, 1] })).toBe(false)
  })
})
