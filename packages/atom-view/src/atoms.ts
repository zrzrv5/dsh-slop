/** Atoms and bonds as three.js objects. Holds the GPU copy of the current frame and knows nothing about passes or cameras. */
import type { Representation, SpeciesStyle, Topology } from '@dsh-slop/workbench-contract'
import {
  BufferAttribute, BufferGeometry, DataTexture, DoubleSide, DynamicDrawUsage, FloatType, GLSL3, InstancedBufferAttribute, InstancedBufferGeometry, IntType, Matrix3, Mesh,
  Points, RawShaderMaterial, RedIntegerFormat, RGBAFormat, RGBFormat, Scene, UnsignedShortType, Vector2, Vector3, Vector4, type IUniform,
} from 'three'
import type { BondList } from './bonds.ts'
import { cellVectors, latticeOf, roundingLimit, type Vec3 } from './cell.ts'
import { covalentRadius, isMetal } from './elements.ts'
import { BOND_RADIUS, REPRESENTATION_SCALE, type Placement } from './placement.ts'
import { BOND_FRAGMENT, BOND_VERTEX, POINT_FRAGMENT, POINT_VERTEX, POSITION_TEXTURE_WIDTH, SPHERE_FRAGMENT, SPHERE_VERTEX } from './shaders.ts'
import { rgb, type Rgb } from './style.ts'

/** Bonds form below 1.2 times the sum of covalent radii, and one that has stretched further since the last search is not drawn. */
export const BOND_FACTOR = 1.2
const BOND_LIMIT = BOND_FACTOR * 1.25

const rowsAsColumns = (matrix: Matrix3, rows: readonly Vec3[]): Matrix3 => {
  const [a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0]] = rows
  return matrix.set(a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2])
}
const asRows = (matrix: Matrix3, rows: readonly Vec3[]): Matrix3 => rowsAsColumns(matrix, rows).transpose()

function quad(): InstancedBufferGeometry {
  const geometry = new InstancedBufferGeometry()
  geometry.setAttribute('corner', new BufferAttribute(new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), 2))
  geometry.setIndex([0, 1, 2, 0, 2, 3])
  geometry.instanceCount = 0
  return geometry
}

type Pass = 'color' | 'simple' | 'pick'
/** Atoms up to this many pixels wide are drawn as points by the simple pass. Larger ones would vanish early at the canvas edge, because a point goes when its centre does. */
const LARGEST_POINT = 128

type Drawable = Mesh<BufferGeometry, RawShaderMaterial> | Points<BufferGeometry, RawShaderMaterial>

export class Atoms {
  readonly scene = new Scene()
  private readonly uniforms = {
    uCell: { value: new Matrix3() }, uInverse: { value: new Matrix3() }, uOrigin: { value: new Vector3() }, uWrap: { value: new Vector3() },
    uClipPlane: { value: new Vector4() }, uClipRange: { value: new Vector2(-1, 1) }, uPalette: { value: null as DataTexture | null },
    uRadiusScale: { value: 1 }, uPixels: { value: 1 }, uPerspective: { value: false },
    uPositions: { value: null as DataTexture | null }, uTypes: { value: null as DataTexture | null },
    uFog: { value: new Vector3() }, uFogStart: { value: 0 }, uFogEnd: { value: 1 }, uFogAmount: { value: 0 },
    uLattice: { value: new Matrix3() }, uDual: { value: new Matrix3() }, uNearest: { value: 0 }, uBondRadius: { value: BOND_RADIUS }, uLongest: { value: BOND_LIMIT },
  } satisfies Record<string, IUniform>
  private readonly spheres: Mesh<InstancedBufferGeometry, RawShaderMaterial>
  private readonly points: Points<BufferGeometry, RawShaderMaterial>
  private readonly bonds: Mesh<InstancedBufferGeometry, RawShaderMaterial>
  private readonly materials = new Map<Drawable, Record<Pass, RawShaderMaterial>>()
  /** Whole spheres on points: a quarter of the vertices, and no instances, which some drivers draw one by one. */
  private readonly balls: RawShaderMaterial
  private largest = 0
  private representation: Representation = 'spheres'
  private positions: Float32Array | null = null
  private types: Uint16Array = new Uint16Array(0)
  private radii = new Float32Array(0)

  constructor(conservativeDepth: boolean, private readonly maxPointSize: number) {
    const defines = conservativeDepth ? { CONSERVATIVE_DEPTH: 1 } : {}
    this.spheres = this.add(new Mesh<InstancedBufferGeometry, RawShaderMaterial>(quad()), SPHERE_VERTEX, SPHERE_FRAGMENT, defines)
    this.points = this.add(new Points<BufferGeometry, RawShaderMaterial>(new BufferGeometry()), POINT_VERTEX, POINT_FRAGMENT, {})
    this.bonds = this.add(new Mesh<InstancedBufferGeometry, RawShaderMaterial>(quad()), BOND_VERTEX, BOND_FRAGMENT, {})
    this.balls = this.material(POINT_VERTEX, POINT_FRAGMENT, { ...defines, SIMPLE: 1, BALL: 1 })
  }

  private material(vertexShader: string, fragmentShader: string, defines: Record<string, number>): RawShaderMaterial {
    // Quads always face the camera, whichever way they are wound.
    return new RawShaderMaterial({ glslVersion: GLSL3, vertexShader, fragmentShader, uniforms: this.uniforms, defines, side: DoubleSide })
  }

  private add<T extends Drawable>(object: T, vertexShader: string, fragmentShader: string, defines: Record<string, number>): T {
    const make = (extra: Record<string, number>): RawShaderMaterial => this.material(vertexShader, fragmentShader, { ...defines, ...extra })
    const materials = { color: make({}), simple: make({ SIMPLE: 1 }), pick: make({ PICK: 1 }) }
    this.materials.set(object, materials)
    object.material = materials.color
    object.frustumCulled = false
    object.matrixAutoUpdate = false
    object.visible = false
    this.scene.add(object)
    return object
  }

  setTopology({ types }: Topology): void {
    this.positions = null
    for (const object of [this.spheres, this.points]) {
      // Dropping the geometry frees its buffers; a new atom count needs new ones anyway.
      object.geometry.dispose()
      const attribute = object === this.spheres ? new InstancedBufferAttribute(types, 1) : new BufferAttribute(types, 1)
      object.geometry.setAttribute('species', attribute)
    }
    this.clearBonds()
    this.uniforms.uTypes.value?.dispose()
    this.uniforms.uTypes.value = null
    this.types = types
  }

  /** Hands the array itself to the GPU upload, which happens at the next draw. */
  setPositions(positions: Float32Array): void {
    const first = this.positions === null
    this.positions = positions
    if (first) {
      const instanced = new InstancedBufferAttribute(positions, 3), plain = new BufferAttribute(positions, 3)
      instanced.setUsage(DynamicDrawUsage); plain.setUsage(DynamicDrawUsage)
      this.spheres.geometry.setAttribute('center', instanced)
      this.spheres.geometry.instanceCount = positions.length / 3
      this.points.geometry.setAttribute('position', plain)
    } else for (const attribute of [this.spheres.geometry.getAttribute('center'), this.points.geometry.getAttribute('position')]) {
      ;(attribute as BufferAttribute).array = positions
      attribute.needsUpdate = true
    }
    if (this.representation === 'ball-and-stick') this.uploadTexture()
  }

  setSpecies(topology: Topology, styles: readonly SpeciesStyle[]): void {
    const width = Math.max(1, topology.species.length), data = new Float32Array(width * 8)
    this.radii = new Float32Array(width)
    this.largest = styles.reduce((most, { radius, visible }) => visible ? Math.max(most, radius) : most, 0)
    topology.species.forEach((species, index) => {
      const { color, radius, visible } = styles[index]!, covalent = covalentRadius(species)
      data.set([...rgb(color), visible ? radius : 0], index * 4)
      data[(width + index) * 4] = covalent
      this.radii[index] = covalent
    })
    const palette = this.uniforms.uPalette.value
    if (palette !== null && palette.image.width === width) { palette.image.data = data; palette.needsUpdate = true; return }
    palette?.dispose()
    const texture = new DataTexture(data, width, 2, RGBAFormat, FloatType)
    texture.needsUpdate = true
    this.uniforms.uPalette.value = texture
  }

  /** What the bond search needs to know about species. Metals bond with each other only where there is nothing else, as in an alloy. */
  bonding(topology: Topology): { readonly radii: Float32Array; readonly apart: Uint8Array } {
    const metals = topology.species.map(isMetal)
    return { radii: this.radii, apart: Uint8Array.from(metals, metal => metal && !metals.every(Boolean) ? 1 : 0) }
  }

  setRepresentation(representation: Representation, radiusScale: number): void {
    const bondsWereOff = this.representation !== 'ball-and-stick'
    this.representation = representation
    this.uniforms.uRadiusScale.value = radiusScale * REPRESENTATION_SCALE[representation]
    this.uniforms.uBondRadius.value = BOND_RADIUS * radiusScale
    if (representation !== 'ball-and-stick') this.clearBonds()
    else if (bondsWereOff && this.positions !== null) this.uploadTexture()
  }

  setPlacement({ cell, inverse, wrap, clip }: Placement): void {
    const u = this.uniforms
    if (cell !== null && inverse !== null) {
      rowsAsColumns(u.uCell.value, cellVectors(cell))
      asRows(u.uInverse.value, inverse)
      u.uOrigin.value.set(...cell.origin)
      const lattice = latticeOf(cell), longest = this.radii.reduce((a, b) => Math.max(a, b), 0) * 2 * BOND_LIMIT
      rowsAsColumns(u.uLattice.value, lattice.basis)
      asRows(u.uDual.value, lattice.dual)
      u.uNearest.value = lattice.basis.length > 0 && roundingLimit(lattice) > longest ? 1 : 0
    } else { u.uNearest.value = 0; for (const matrix of [u.uCell, u.uInverse]) matrix.value.set(0, 0, 0, 0, 0, 0, 0, 0, 0) }
    u.uWrap.value.fromArray(wrap.map(Number))
    if (clip === null) { u.uClipPlane.value.set(0, 0, 0, 0); u.uClipRange.value.set(-1, 1) }
    else {
      const bound = (value: number): number => Math.max(-1e30, Math.min(1e30, value))
      u.uClipPlane.value.set(...clip.row, clip.offset)
      u.uClipRange.value.set(bound(clip.min), bound(clip.max))
    }
  }

  setBonds({ count, atoms, images }: BondList): void {
    this.clearBonds()
    if (count === 0) return
    const { geometry } = this.bonds, image = new InstancedBufferAttribute(images, 4)
    image.gpuType = IntType
    geometry.setAttribute('atoms', new InstancedBufferAttribute(atoms, 2))
    geometry.setAttribute('image', image)
    geometry.instanceCount = count
  }

  /** `pixels` is screen pixels per Å, or at 1 Å distance in perspective. */
  prepare(pass: Pass, pixels: number, perspective: boolean): void {
    this.uniforms.uPixels.value = pixels
    this.uniforms.uPerspective.value = perspective
    for (const [object, materials] of this.materials) object.material = materials[pass]
    const ready = this.positions !== null && this.positions.length > 0, flat = this.representation === 'points'
    const balls = pass === 'simple' && !flat && !perspective && 2 * this.largest * this.uniforms.uRadiusScale.value * pixels <= Math.min(LARGEST_POINT, this.maxPointSize)
    if (balls) this.points.material = this.balls
    this.points.visible = ready && (flat || balls)
    this.spheres.visible = ready && !flat && !balls
    this.bonds.visible = ready && this.bonds.geometry.instanceCount > 0
  }

  /** Haze for the simple pass; the full one adds it later, per pixel. */
  setFog(color: Rgb, start: number, end: number, amount: number): void {
    const { uFog, uFogStart, uFogEnd, uFogAmount } = this.uniforms
    uFog.value.set(...color)
    uFogStart.value = start; uFogEnd.value = end; uFogAmount.value = amount
  }

  dispose(): void {
    for (const [object, materials] of this.materials) { object.geometry.dispose(); for (const material of Object.values(materials)) material.dispose() }
    this.balls.dispose()
    for (const texture of [this.uniforms.uPalette, this.uniforms.uPositions, this.uniforms.uTypes]) texture.value?.dispose()
  }

  private clearBonds(): void {
    this.bonds.geometry.dispose()
    this.bonds.geometry.instanceCount = 0
  }

  /** Bonds look positions up by atom, so they need them in a texture. */
  private uploadTexture(): void {
    const positions = this.positions!, height = Math.max(1, Math.ceil(positions.length / 3 / POSITION_TEXTURE_WIDTH)), size = POSITION_TEXTURE_WIDTH * height
    let texture = this.uniforms.uPositions.value
    if (texture === null || texture.image.height !== height) {
      texture?.dispose()
      this.uniforms.uPositions.value = texture = new DataTexture(new Float32Array(size * 3), POSITION_TEXTURE_WIDTH, height, RGBFormat, FloatType)
      // three.js does not derive this one from format and type.
      texture.internalFormat = 'RGB32F'
    }
    ;(texture.image.data as Float32Array).set(positions)
    texture.needsUpdate = true
    if (this.uniforms.uTypes.value !== null) return
    const data = new Uint16Array(size)
    data.set(this.types)
    const types = new DataTexture(data, POSITION_TEXTURE_WIDTH, height, RedIntegerFormat, UnsignedShortType)
    types.needsUpdate = true
    this.uniforms.uTypes.value = types
  }
}
