/** Pure camera operations on `CameraState`, plus the three.js cameras made from it. */
import type { CameraState, ViewDirection, ViewInsets } from '@dsh-slop/workbench-contract'
import { Matrix4, OrthographicCamera, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { add, cross, dot, sub, times, type Vec3 } from './cell.ts'

export interface Viewport { readonly width: number; readonly height: number }
export interface Axes { readonly right: Vec3; readonly up: Vec3; readonly back: Vec3 }

/**
 * The visible half extent at the target is `distance * HALF_VIEW / zoom` along the canvas's shorter side, in both projections.
 * Switching projection therefore keeps the size, and narrowing a pane never crops a fitted model.
 */
const HALF_VIEW = Math.tan(Math.PI / 12)
const MIN_EXTENT = 0.5
const MAX_EXTENT = 1e6

const unit = (v: Vec3): Vec3 => times(v, 1 / Math.hypot(...v))
const perpendicular = (v: Vec3): Vec3 => cross(Math.abs(v[2]) < 0.9 * Math.hypot(...v) ? [0, 0, 1] : [0, 1, 0], v)

export function cameraAxes({ position, target, up }: CameraState): Axes {
  const offset = sub(position, target), back = dot(offset, offset) > 0 ? unit(offset) : [0, 0, 1] as const
  const side = cross(up, back), right = unit(dot(side, side) > 1e-12 * dot(up, up) ? side : perpendicular(back))
  return { right, up: cross(back, right), back }
}

export const distanceOf = ({ position, target }: CameraState): number => Math.hypot(...sub(position, target))
export const halfExtent = (state: CameraState): number => distanceOf(state) * HALF_VIEW / state.zoom
/** Å per CSS pixel at the target. */
export const unitsPerPixel = (state: CameraState, { width, height }: Viewport): number => halfExtent(state) * 2 / Math.min(width, height)

export const isCameraState = (state: CameraState): boolean =>
  [...state.position, ...state.target, ...state.up, state.zoom].every(Number.isFinite) && state.zoom > 0 && distanceOf(state) > 0 && Math.hypot(...state.up) > 0

const moved = (state: CameraState, by: Vec3): CameraState => ({ ...state, position: add(state.position, by), target: add(state.target, by) })

/** Turntable around the target: horizontal turns about z, vertical about the screen's horizontal. `flip` keeps the direction natural upside down. */
export function orbit(state: CameraState, horizontal: number, vertical: number, flip = false): CameraState {
  const { right } = cameraAxes(state)
  const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), flip ? horizontal : -horizontal)
    .multiply(new Quaternion().setFromAxisAngle(new Vector3(...right), -vertical))
  const apply = (v: Vec3): Vec3 => new Vector3(...v).applyQuaternion(turn).toArray()
  return { ...state, position: add(state.target, apply(sub(state.position, state.target))), up: unit(apply(cameraAxes(state).up)) }
}

/** Move the model by CSS pixels. */
export function pan(state: CameraState, dx: number, dy: number, viewport: Viewport): CameraState {
  const { right, up } = cameraAxes(state), scale = unitsPerPixel(state, viewport)
  return moved(state, add(times(right, -dx * scale), up, dy * scale))
}

/** Magnify by `factor` and keep the point under `(x, y)` in place. Orthographic changes `zoom`; perspective moves closer. */
export function zoomAt(state: CameraState, factor: number, x: number, y: number, viewport: Viewport): CameraState {
  const extent = halfExtent(state), next = Math.min(MAX_EXTENT, Math.max(MIN_EXTENT, extent / factor)), ratio = next / extent
  const { right, up, back } = cameraAxes(state), scale = unitsPerPixel(state, viewport) * (1 - ratio)
  const shifted = moved(state, add(times(right, (x - viewport.width / 2) * scale), up, (viewport.height / 2 - y) * scale))
  return state.projection === 'orthographic'
    ? { ...shifted, zoom: state.zoom / ratio }
    : { ...shifted, position: add(shifted.target, back, distanceOf(state) * ratio) }
}

const DIRECTIONS: Record<ViewDirection, readonly [back: Vec3, up: Vec3]> = {
  x: [[1, 0, 0], [0, 0, 1]], '-x': [[-1, 0, 0], [0, 0, 1]],
  y: [[0, 1, 0], [0, 0, 1]], '-y': [[0, -1, 0], [0, 0, 1]],
  z: [[0, 0, 1], [0, 1, 0]], '-z': [[0, 0, -1], [0, 1, 0]],
  iso: [unit([0.52, -0.77, 0.4]), [0, 0, 1]],
}

/** Look from the named side towards the target, at the same size. */
export function lookFrom(state: CameraState, direction: ViewDirection): CameraState {
  const [back, up] = DIRECTIONS[direction]
  return { ...state, position: add(state.target, back, distanceOf(state)), up: cameraAxes({ ...state, target: [0, 0, 0], position: back, up }).up }
}

/** The part of the canvas that floating controls leave free, or all of it when they leave nothing usable. */
export function freeArea({ width, height }: Viewport, { top, right, bottom, left }: ViewInsets): { x: number; y: number; width: number; height: number } {
  const free = { x: left, y: top, width: width - left - right, height: height - top - bottom }
  return free.width >= 32 && free.height >= 32 ? free : { x: 0, y: 0, width, height }
}

const FIT_MARGIN = 1.06

/** Keep the orientation and place `points`, padded by `radius`, in the free area. */
export function fitTo(state: CameraState, points: readonly Vec3[], radius: number, viewport: Viewport, insets: ViewInsets): CameraState {
  const axes = cameraAxes(state), area = freeArea(viewport, insets), short = Math.min(viewport.width, viewport.height)
  const local = points.map(point => [dot(point, axes.right), dot(point, axes.up), dot(point, axes.back)] as const)
  const range = (values: readonly number[]): { middle: number; half: number } => {
    const low = Math.min(...values), high = Math.max(...values)
    return { middle: (low + high) / 2, half: (high - low) / 2 }
  }
  // Slope from the camera axis to the edge of the free area in each direction.
  const across = HALF_VIEW * area.width / short / FIT_MARGIN, along = HALF_VIEW * area.height / short / FIT_MARGIN
  // The same measure from the canvas centre to the centre of the free area.
  const aside = HALF_VIEW * (area.x * 2 + area.width - viewport.width) / short, above = HALF_VIEW * (viewport.height - area.y * 2 - area.height) / short
  const x = range(local.map(point => point[0])), y = range(local.map(point => point[1])), z = range(local.map(point => point[2]))
  let cx = x.middle, cy = y.middle, distance = Math.max(MIN_EXTENT / HALF_VIEW, (x.half + radius) / across, (y.half + radius) / along)
  if (state.projection === 'perspective') {
    distance += z.half + radius
    // Near corners look larger, so centre and distance depend on each other. This settles within a few rounds.
    for (let round = 0; round < 12; round++) {
      const seen = (k: 0 | 1, center: number): { middle: number; half: number } => range(local.flatMap(point =>
        [-radius, radius].map(edge => (point[k] - center + edge) / (distance - (point[2] - z.middle)))))
      const h = seen(0, cx), v = seen(1, cy)
      cx += (h.middle - aside) * distance; cy += (v.middle - above) * distance
      distance = Math.max(z.half + radius * 2, MIN_EXTENT / HALF_VIEW, distance * Math.max(h.half / across, v.half / along))
    }
  } else { cx -= aside * distance; cy -= above * distance }
  const target = add(add(times(axes.right, cx), axes.up, cy), axes.back, z.middle)
  return { ...state, target, position: add(target, axes.back, distance), up: axes.up, zoom: 1 }
}

const quaternionOf = ({ right, up, back }: Axes): Quaternion =>
  new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(new Vector3(...right), new Vector3(...up), new Vector3(...back)))

/** Point `t` of the way from one view to another, turning about the target and zooming evenly. */
export function between(from: CameraState, to: CameraState, t: number): CameraState {
  if (t >= 1) return to
  const turn = quaternionOf(cameraAxes(from)).slerp(quaternionOf(cameraAxes(to)), t)
  const mix = (a: number, b: number): number => a * (b / a) ** t
  const target = add(times(from.target, 1 - t), to.target, t)
  const back = new Vector3(0, 0, 1).applyQuaternion(turn).toArray(), up = new Vector3(0, 1, 0).applyQuaternion(turn).toArray()
  return { ...to, target, position: add(target, back, mix(distanceOf(from), distanceOf(to))), up, zoom: mix(from.zoom, to.zoom) }
}

/** Holds both three.js cameras and keeps the depth range tight around the scene for precision. */
export class CameraRig {
  private readonly orthographic = new OrthographicCamera()
  private readonly perspective = new PerspectiveCamera()

  update(state: CameraState, viewport: Viewport, center: Vec3, radius: number): OrthographicCamera | PerspectiveCamera {
    const camera = state.projection === 'orthographic' ? this.orthographic : this.perspective
    const { right, up, back } = cameraAxes(state), short = Math.min(viewport.width, viewport.height), half = halfExtent(state)
    camera.quaternion.copy(quaternionOf({ right, up, back }))
    camera.position.set(...state.position)
    const depth = dot(sub(state.position, center), back), reach = radius * 1.001 + 0.01
    camera.far = depth + reach
    if (camera === this.orthographic) {
      camera.near = depth - reach
      camera.top = half * viewport.height / short; camera.bottom = -camera.top
      camera.right = half * viewport.width / short; camera.left = -camera.right
    } else if (camera === this.perspective) {
      camera.near = Math.max(depth - reach, reach * 0.002)
      camera.far = Math.max(camera.far, camera.near * 2)
      camera.aspect = viewport.width / viewport.height
      camera.fov = Math.atan(HALF_VIEW / state.zoom * viewport.height / short) * 360 / Math.PI
    }
    camera.clearViewOffset()
    camera.updateMatrixWorld()
    return camera
  }
}
