/**
 * A still picture of one frame without WebGL: shaded spheres with a depth buffer, drawn into pixels.
 * Used for a Chat figure before it is started, and when WebGL is unavailable.
 */
import type { AtomViewStyle, Cell, Frame, Topology } from '@dsh-slop/workbench-contract'
import { cellVectors } from './format.ts'

type Vector = readonly [number, number, number]
export interface Projection {
  readonly right: Vector
  readonly up: Vector
  /** From the scene towards the eye. */
  readonly eye: Vector
  readonly target: Vector
  /** Pixels per Å. */
  readonly scale: number
}
export type StillStyle = Pick<AtomViewStyle, 'species' | 'radiusScale' | 'showCell' | 'wrap' | 'clip' | 'theme' | 'representation'>

const dot = (a: Vector, b: Vector): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vector, b: Vector): Vector => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (a: Vector): Vector => { const size = Math.hypot(...a) || 1; return [a[0] / size, a[1] / size, a[2] / size] }

export function basis(eye: Vector, upHint: Vector = [0, 0, 1]): Pick<Projection, 'right' | 'up' | 'eye'> {
  const toEye = unit(eye)
  const hint: Vector = Math.abs(dot(toEye, unit(upHint))) > 0.999 ? [0, 1, 0] : upHint
  const right = unit(cross(hint, toEye))
  return { right, up: cross(toEye, right), eye: toEye }
}

/** Corner 0 is the origin; 4, 2 and 1 in the index add a, b and c. */
export function cellCorners(cell: Cell): Vector[] {
  const out: Vector[] = [], [a, b, c] = cellVectors(cell), o = cell.origin
  for (const i of [0, 1]) for (const j of [0, 1]) for (const k of [0, 1]) out.push([o[0] + i * a[0] + j * b[0] + k * c[0], o[1] + i * a[1] + j * b[1] + k * c[1], o[2] + i * a[2] + j * b[2] + k * c[2]])
  return out
}

/** The eight corners that must stay in view: the cell, or the atoms' bounds without one. */
export function corners(frame: Frame): Vector[] {
  if (frame.cell !== undefined) return cellCorners(frame.cell)
  const out: Vector[] = []
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], p = frame.positions
  for (let i = 0; i < p.length; i++) { const axis = i % 3; min[axis] = Math.min(min[axis]!, p[i]!); max[axis] = Math.max(max[axis]!, p[i]!) }
  if (p.length === 0) return [[0, 0, 0]]
  for (const x of [min[0]!, max[0]!]) for (const y of [min[1]!, max[1]!]) for (const z of [min[2]!, max[2]!]) out.push([x, y, z])
  return out
}

/** The direction of the 3D view's `iso`. */
const ISO: Vector = [0.52, -0.77, 0.4]

/** Fit the whole model closely into `width` × `height`, seen from `eye`. `radius` is how far atoms reach beyond their centres, in Å. */
export function fitProjection(frame: Frame, width: number, height: number, radius: number, eye: Vector = ISO, up?: Vector): Projection {
  const axes = basis(eye, up), points = corners(frame)
  const span = (axis: Vector): readonly [number, number] => {
    const values = points.map(point => dot(point, axis))
    return [Math.min(...values), Math.max(...values)]
  }
  const [left, right] = span(axes.right), [bottom, top] = span(axes.up), [far, near] = span(axes.eye), margin = Math.max(radius * 2, 0.1)
  const scale = Math.min(width / (right - left + margin), height / (top - bottom + margin))
  const mid = (axis: Vector, low: number, high: number): Vector => [axis[0] * (low + high) / 2, axis[1] * (low + high) / 2, axis[2] * (low + high) / 2]
  const x = mid(axes.right, left, right), y = mid(axes.up, bottom, top), z = mid(axes.eye, far, near)
  return { ...axes, target: [x[0] + y[0] + z[0], x[1] + y[1] + z[1], x[2] + y[2] + z[2]], scale }
}

export function invert(cell: Cell): readonly [Vector, Vector, Vector] | undefined {
  const [a, b, c] = cellVectors(cell), volume = dot(a, cross(b, c))
  if (Math.abs(volume) < 1e-9) return undefined
  const over = (v: Vector): Vector => [v[0] / volume, v[1] / volume, v[2] / volume]
  return [over(cross(b, c)), over(cross(c, a)), over(cross(a, b))]
}

const drawnSize = ({ representation }: StillStyle): number => representation === 'points' ? 0.3 : representation === 'ball-and-stick' ? 0.5 : 1
/** Å of the largest atom on show. */
export const largestRadius = (style: StillStyle): number => style.species.reduce((most, { radius, visible }) => visible ? Math.max(most, radius) : most, 0) * style.radiusScale * drawnSize(style)

/** Draws into `image`, which stays transparent where there is nothing. */
export function drawStill(image: ImageData, frame: Frame, topology: Topology, style: StillStyle, view: Projection): void {
  const { width, height, data } = image, pixels = new Uint32Array(data.buffer, data.byteOffset, width * height)
  const depth = new Float32Array(width * height).fill(-Infinity)
  pixels.fill(0)
  const { right, up, eye, target, scale } = view, { positions, cell } = frame
  const inverse = cell === undefined ? undefined : invert(cell), vectors = cell === undefined ? undefined : cellVectors(cell)
  const size = drawnSize(style)
  const kinds = style.species.map(species => ({
    r: parseInt(species.color.slice(1, 3), 16), g: parseInt(species.color.slice(3, 5), 16), b: parseInt(species.color.slice(5, 7), 16),
    radius: species.radius * style.radiusScale * size * scale, visible: species.visible,
  }))
  const fog = style.theme === 'dark' ? 21 : 255, halfW = width / 2, halfH = height / 2
  const reach = Math.max(...corners(frame).map(point => Math.abs(dot([point[0] - target[0], point[1] - target[1], point[2] - target[2]], eye))), 1)
  const clip = style.clip, clipAxis = clip === null ? -1 : 'abc'.indexOf(clip.axis)
  // Light from the upper left, slightly in front.
  const lx = -0.42, ly = 0.55, lz = 0.72
  for (let i = 0; i < topology.atomCount; i++) {
    const kind = kinds[topology.types[i]!]
    if (kind === undefined || !kind.visible) continue
    let x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!
    if (cell !== undefined && inverse !== undefined && vectors !== undefined && (style.wrap || clipAxis >= 0)) {
      const o = cell.origin, p: Vector = [x - o[0], y - o[1], z - o[2]]
      const f = [dot(p, inverse[0]), dot(p, inverse[1]), dot(p, inverse[2])]
      if (style.wrap) {
        for (let axis = 0; axis < 3; axis++) if (cell.periodic[axis]) {
          const shift = Math.floor(f[axis]!), v = vectors[axis]!
          f[axis] = f[axis]! - shift; x -= shift * v[0]; y -= shift * v[1]; z -= shift * v[2]
        }
      }
      if (clip !== null && (f[clipAxis]! < clip.min || f[clipAxis]! > clip.max)) continue
    }
    x -= target[0]; y -= target[1]; z -= target[2]
    const px = halfW + (x * right[0] + y * right[1] + z * right[2]) * scale, py = halfH - (x * up[0] + y * up[1] + z * up[2]) * scale
    const along = x * eye[0] + y * eye[1] + z * eye[2], radius = Math.max(kind.radius, 0.6)
    const x0 = Math.max(0, Math.ceil(px - radius)), x1 = Math.min(width - 1, Math.floor(px + radius))
    const y0 = Math.max(0, Math.ceil(py - radius)), y1 = Math.min(height - 1, Math.floor(py + radius))
    const haze = 0.42 * Math.max(0, Math.min(1, 0.5 - along / reach / 2))
    for (let sy = y0; sy <= y1; sy++) for (let sx = x0; sx <= x1; sx++) {
      const nx = (sx - px) / radius, ny = (py - sy) / radius, flat = nx * nx + ny * ny
      if (flat > 1) continue
      const nz = Math.sqrt(1 - flat), d = along + nz * radius / scale, at = sy * width + sx
      if (d <= depth[at]!) continue
      depth[at] = d
      const lit = Math.max(0, nx * lx + ny * ly + nz * lz), shine = lit > 0.94 ? (lit - 0.94) * 700 : 0, tone = (0.42 + 0.68 * lit) * (0.72 + 0.28 * nz)
      const r = Math.min(255, kind.r * tone + shine), g = Math.min(255, kind.g * tone + shine), b = Math.min(255, kind.b * tone + shine)
      pixels[at] = 0xff000000 | (b + (fog - b) * haze) << 16 | (g + (fog - g) * haze) << 8 | (r + (fog - r) * haze)
    }
  }
  if (style.showCell && cell !== undefined) drawCell(pixels, depth, width, height, frame, view, style.theme)
}

function drawCell(pixels: Uint32Array, depth: Float32Array, width: number, height: number, frame: Frame, view: Projection, theme: 'light' | 'dark'): void {
  const points = corners(frame), color = theme === 'dark' ? 0xff9c948f : 0xff8c8781, thick = Math.max(1, Math.round(Math.min(width, height) / 700))
  for (let from = 0; from < 8; from++) for (const bit of [1, 2, 4]) {
    if ((from & bit) !== 0) continue
    const project = (point: Vector): Vector => {
      const p: Vector = [point[0] - view.target[0], point[1] - view.target[1], point[2] - view.target[2]]
      return [width / 2 + dot(p, view.right) * view.scale, height / 2 - dot(p, view.up) * view.scale, dot(p, view.eye)]
    }
    const a = project(points[from]!), b = project(points[from | bit]!), steps = Math.min(8192, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), 1)))
    for (let s = 0; s <= steps; s++) {
      const t = s / steps, x = Math.round(a[0] + (b[0] - a[0]) * t), y = Math.round(a[1] + (b[1] - a[1]) * t), z = a[2] + (b[2] - a[2]) * t
      for (let ox = 0; ox < thick; ox++) for (let oy = 0; oy < thick; oy++) {
        const sx = x + ox, sy = y + oy
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue
        const at = sy * width + sx
        if (z >= depth[at]!) { pixels[at] = color; depth[at] = z }
      }
    }
  }
}

/** Where a coordinate is drawn: inside the cell along periodic axes when wrapping. */
export function drawnAt(point: Vector, cell: Cell | undefined, wrap: boolean): Vector {
  const inverse = cell === undefined || !wrap ? undefined : invert(cell)
  if (cell === undefined || inverse === undefined) return point
  const o = cell.origin, p: Vector = [point[0] - o[0], point[1] - o[1], point[2] - o[2]]
  let out = point
  cellVectors(cell).forEach((v, axis) => {
    const shift = cell.periodic[axis] ? Math.floor(dot(p, inverse[axis]!)) : 0
    out = [out[0] - shift * v[0], out[1] - shift * v[1], out[2] - shift * v[2]]
  })
  return out
}
