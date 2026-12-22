import type { AtomView, CameraState, ViewDirection } from '@dsh-slop/workbench-contract'
import { basis } from './still.ts'

type Vector = readonly [number, number, number]
const turn = (v: Vector, axis: Vector, angle: number): Vector => {
  const cos = Math.cos(angle), sin = Math.sin(angle), along = (v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2]) * (1 - cos)
  return [
    v[0] * cos + (axis[1] * v[2] - axis[2] * v[1]) * sin + axis[0] * along,
    v[1] * cos + (axis[2] * v[0] - axis[0] * v[2]) * sin + axis[1] * along,
    v[2] * cos + (axis[0] * v[1] - axis[1] * v[0]) * sin + axis[2] * along,
  ]
}

export function cameraAxes({ position, target, up }: CameraState): ReturnType<typeof basis> {
  return basis([position[0] - target[0], position[1] - target[1], position[2] - target[2]], up)
}

/** Turn around the target by degrees, as if dragging right and down. */
export function rotate(view: AtomView, right: number, down: number): void {
  const camera = view.camera, axes = cameraAxes(camera), { position, target } = camera
  const spin = (v: Vector): Vector => turn(turn(v, axes.up, -right * Math.PI / 180), axes.right, -down * Math.PI / 180)
  const offset = spin([position[0] - target[0], position[1] - target[1], position[2] - target[2]])
  view.camera = { ...camera, position: [target[0] + offset[0], target[1] + offset[1], target[2] + offset[2]], up: spin(axes.up) }
}

export function zoom(view: AtomView, factor: number): void {
  const camera = view.camera
  view.camera = { ...camera, zoom: camera.zoom * factor }
}

/** Asking again for the axis already faced looks from the other side. */
export function lookOrFlip(view: AtomView, direction: ViewDirection): ViewDirection {
  if (direction === 'iso') return direction
  const sign = direction.startsWith('-') ? -1 : 1, axis = direction.slice(-1) as 'x' | 'y' | 'z'
  if (cameraAxes(view.camera).eye['xyz'.indexOf(axis)]! * sign < 0.9999) return direction
  return sign < 0 ? axis : `-${axis}`
}
