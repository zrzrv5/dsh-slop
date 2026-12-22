/** Cell edges, axis indicator, selection rings and measurement lines, drawn smoothly over the shaded atoms. */
import { BufferAttribute, CustomBlending, DynamicDrawUsage, GLSL3, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, OneFactor, OneMinusSrcAlphaFactor, RawShaderMaterial, Vector2, type IUniform, type Matrix4 } from 'three'
import type { Axes } from './camera.ts'
import { dot, sub, type Vec3 } from './cell.ts'
import { OVERLAY_FRAGMENT, OVERLAY_VERTEX } from './shaders.ts'
import { rgb } from './style.ts'

export interface LineStyle {
  readonly color: string
  readonly alpha?: number
  /** CSS pixels. */
  readonly width: number
  readonly dash?: number
  /** Opacity where atoms cover it; 1 ignores depth. */
  readonly hidden?: number
}

/** Strokes of the letters X, Y and Z. */
const LETTERS: readonly (readonly (readonly [number, number, number, number])[])[] = [
  [[-1, -1, 1, 1], [-1, 1, 1, -1]],
  [[-1, 1, 0, 0], [1, 1, 0, 0], [0, 0, 0, -1.1]],
  [[-1, 1, 1, 1], [1, 1, -1, -1], [-1, -1, 1, -1]],
]
const STRIDE = 14

export class Overlay {
  readonly mesh: Mesh<InstancedBufferGeometry, RawShaderMaterial>
  readonly uniforms = {
    uViewport: { value: new Vector2(1, 1) }, uShift: { value: new Vector2() }, uPixels: { value: 1 }, uPerspective: { value: false },
    uDepth: { value: null }, uUnproject: { value: null as Matrix4 | null }, uResolution: { value: new Vector2(1, 1) }, uRatio: { value: 1 }, uBias: { value: 0.05 },
  } satisfies Record<string, IUniform>
  private data = new Float32Array(0)
  private values: number[] = []

  constructor() {
    const geometry = new InstancedBufferGeometry()
    geometry.setAttribute('corner', new BufferAttribute(new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), 2))
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    this.mesh = new Mesh(geometry, new RawShaderMaterial({
      glslVersion: GLSL3, vertexShader: OVERLAY_VERTEX, fragmentShader: OVERLAY_FRAGMENT, uniforms: this.uniforms, depthTest: false, depthWrite: false,
      transparent: true, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    }))
    this.mesh.frustumCulled = false
  }

  clear(): void { this.values = [] }

  /** A segment between view-space points. `near` drops the part behind a perspective camera. */
  line(a: Vec3, b: Vec3, near: number | null, style: LineStyle): void {
    if (near !== null) {
      const limit = -near * 1.01
      if (a[2] > limit && b[2] > limit) return
      const cut = (inside: Vec3, outside: Vec3): Vec3 => {
        const t = (limit - inside[2]) / (outside[2] - inside[2])
        return [inside[0] + (outside[0] - inside[0]) * t, inside[1] + (outside[1] - inside[1]) * t, limit]
      }
      if (a[2] > limit) a = cut(b, a)
      else if (b[2] > limit) b = cut(a, b)
    }
    this.push(a, b, style, 0)
  }

  /** A ring just outside a sphere at a view-space point. */
  ring(center: Vec3, radius: number, gap: number, style: LineStyle): void { this.push(center, [radius, gap, 0], style, 2) }

  /** Arrows along x, y and z at `origin`, in CSS pixels from the canvas centre with y up. */
  axes(origin: readonly [number, number], length: number, axes: Axes, colors: readonly [string, string, string], halo: string): void {
    const arrows = colors.map((color, k) => {
      const world = [0, 0, 0] as [number, number, number]
      world[k] = 1
      return { color, k, x: dot(world, axes.right), y: dot(world, axes.up), z: dot(world, axes.back) }
    }).sort((a, b) => a.z - b.z)
    const [ox, oy] = origin
    const strokes: { readonly from: readonly [number, number]; readonly to: readonly [number, number]; readonly style: LineStyle }[] = []
    const stroke = (x0: number, y0: number, x1: number, y1: number, style: LineStyle): void => { strokes.push({ from: [ox + x0, oy + y0], to: [ox + x1, oy + y1], style }) }
    for (const { color, k, x, y, z } of arrows) {
      // Arrows pointing away recede instead of reading as equal.
      const alpha = 0.7 + 0.3 * (z * 0.5 + 0.5), flat = Math.hypot(x, y), style = { color, alpha, width: 2 }
      stroke(0, 0, x * length, y * length, style)
      if (flat > 0.12) {
        const ux = x / flat, uy = y / flat, size = 5 * Math.min(1, flat * 2)
        for (const side of [-1, 1]) stroke(x * length, y * length, x * length - ux * size + uy * size * 0.62 * side, y * length - uy * size - ux * size * 0.62 * side, style)
      }
      const reach = length + 9, lx = flat > 0.12 ? x * reach : 7, ly = flat > 0.12 ? y * reach : 7
      for (const [x0, y0, x1, y1] of LETTERS[k]!) stroke(lx + x0 * 2.6, ly + y0 * 3.2, lx + x1 * 2.6, ly + y1 * 3.2, { color, alpha, width: 1.35 })
    }
    // Atoms may lie behind the arrows, in any colour.
    for (const { from, to, style } of strokes) this.push([...from, 0], [...to, 0], { color: halo, alpha: 0.8, width: style.width + 3 }, 1)
    for (const { from, to, style } of strokes) this.push([...from, 0], [...to, 0], style, 1)
  }

  /** Move this frame's shapes to the GPU. Shapes are few, so they are rebuilt whenever the picture changes. */
  upload(): void {
    const { geometry } = this.mesh, count = this.values.length / STRIDE
    if (this.values.length > this.data.length) {
      geometry.dispose()
      this.data = new Float32Array(Math.max(64 * STRIDE, this.values.length * 2))
      const capacity = this.data.length / STRIDE
      let from = 0
      // One tightly packed block per attribute keeps the shader's inputs plain.
      for (const [name, size] of [['a', 3], ['b', 3], ['color', 4], ['shape', 4]] as const) {
        const attribute = new InstancedBufferAttribute(this.data.subarray(from, from + size * capacity), size)
        attribute.setUsage(DynamicDrawUsage)
        geometry.setAttribute(name, attribute)
        from += size * capacity
      }
    }
    geometry.instanceCount = count
    if (count === 0) return
    let at = 0
    for (const [name, size] of [['a', 3], ['b', 3], ['color', 4], ['shape', 4]] as const) {
      const attribute = geometry.getAttribute(name) as InstancedBufferAttribute
      for (let i = 0; i < count; i++) for (let k = 0; k < size; k++) attribute.array[i * size + k] = this.values[i * STRIDE + at + k]!
      attribute.needsUpdate = true
      at += size
    }
  }

  dispose(): void { this.mesh.geometry.dispose(); this.mesh.material.dispose() }

  private push(a: Vec3, b: Vec3, { color, alpha = 1, width, dash = 0, hidden = 1 }: LineStyle, mode: number): void {
    this.values.push(...a, ...b, ...rgb(color), alpha, width, dash, hidden, mode)
  }
}

export const toView = (point: Vec3, eye: Vec3, { right, up, back }: Axes): Vec3 => {
  const from = sub(point, eye)
  return [dot(from, right), dot(from, up), dot(from, back)]
}
