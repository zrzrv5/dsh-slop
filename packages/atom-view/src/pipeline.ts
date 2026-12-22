/** The passes that turn atoms into a picture: surfaces, occlusion, shading, and either a quick smooth copy or an accumulated average. */
import {
  BufferAttribute, BufferGeometry, Color, ConstantAlphaFactor, CustomBlending, DepthTexture, GLSL3, HalfFloatType, LinearFilter, Matrix4, Mesh, NearestFilter, NoBlending,
  OneMinusConstantAlphaFactor, Camera, RawShaderMaterial, RedFormat, UnsignedIntType, Vector2, Vector3, WebGLRenderTarget, type IUniform, type OrthographicCamera,
  type PerspectiveCamera, type WebGLRenderer,
} from 'three'
import type { Atoms } from './atoms.ts'
import type { Overlay } from './overlay.ts'
import { isSimple, type Tier } from './quality.ts'
import { BLUR_FRAGMENT, OCCLUSION_FRAGMENT, PRESENT_FRAGMENT, SCREEN_VERTEX, SHADE_FRAGMENT } from './shaders.ts'
import type { Rgb } from './style.ts'

export type ViewCamera = OrthographicCamera | PerspectiveCamera

export interface Look {
  readonly background: Rgb
  readonly backgroundAlpha: number
  readonly fog: Rgb
  readonly fogStart: number
  readonly fogEnd: number
  readonly dark: boolean
  /** Å: depth step that counts as one atom in front of another. */
  readonly atomSize: number
  readonly devicePixelRatio: number
}

/** Å around a point that can shade it. */
const OCCLUSION_REACH = 4.6

const pixelTarget = (filter: typeof NearestFilter | typeof LinearFilter = NearestFilter): WebGLRenderTarget =>
  new WebGLRenderTarget(1, 1, { minFilter: filter, magFilter: filter, depthBuffer: false })
const grayTarget = (): WebGLRenderTarget => new WebGLRenderTarget(1, 1, { format: RedFormat, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false })

/** Textures for one output size. The view has one; a capture makes its own. */
export class Targets {
  readonly surfaces = new WebGLRenderTarget(1, 1, { count: 2, minFilter: NearestFilter, magFilter: NearestFilter, depthTexture: new DepthTexture(1, 1, UnsignedIntType) })
  readonly occlusion = grayTarget()
  readonly blurred = grayTarget()
  readonly shaded = pixelTarget(LinearFilter)
  /** The simple pass: colour and depth at once. */
  readonly simple = new WebGLRenderTarget(1, 1, { minFilter: LinearFilter, magFilter: LinearFilter, depthTexture: new DepthTexture(1, 1, UnsignedIntType) })
  readonly average = new WebGLRenderTarget(1, 1, { type: HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false })

  constructor(public width: number, public height: number) {}

  fit(tier: Tier, accumulate: boolean): void {
    const { scale, occlusionScale } = tier
    const size = (factor: number): [number, number] => [Math.max(1, Math.round(this.width * factor)), Math.max(1, Math.round(this.height * factor))]
    if (accumulate) this.average.setSize(this.width, this.height)
    if (isSimple(tier)) { this.simple.setSize(...size(scale)); return }
    this.surfaces.setSize(...size(scale))
    this.shaded.setSize(...size(scale))
    this.occlusion.setSize(...size(scale * occlusionScale))
    this.blurred.setSize(...size(scale * occlusionScale))
  }

  dispose(): void {
    for (const target of [this.surfaces, this.simple]) target.depthTexture?.dispose()
    for (const target of [this.surfaces, this.simple, this.occlusion, this.blurred, this.shaded, this.average]) target.dispose()
  }
}

const fogAmount = ({ dark }: Look): number => dark ? 0.5 : 0.36

/** Screen passes ignore it, but three.js wants one. */
const NO_CAMERA = new Camera()

/** Sub-pixel offsets that fill a pixel evenly for any number of samples (R2 sequence), after one centred sample. */
export const jitter = (sample: number): [number, number] => sample === 0 ? [0, 0] : [(0.5 + sample * 0.7548776662) % 1 - 0.5, (0.5 + sample * 0.5698402910) % 1 - 0.5]

export class Pipeline {
  private readonly uniforms = {
    uDepth: { value: null as unknown }, uNormal: { value: null as unknown }, uColor: { value: null as unknown }, uOcclusion: { value: null as unknown },
    uUnproject: { value: new Matrix4() }, uTexel: { value: new Vector2() }, uTaps: { value: 8 }, uReach: { value: OCCLUSION_REACH }, uPixels: { value: 1 }, uMaxPixels: { value: 100 },
    uTurn: { value: 0 }, uPerspective: { value: false }, uStep: { value: new Vector2() }, uTolerance: { value: 1 },
    uBackground: { value: new Vector3() }, uFog: { value: new Vector3() }, uBackgroundAlpha: { value: 1 }, uFogStart: { value: 0 }, uFogEnd: { value: 1 }, uFogAmount: { value: 0 },
    uEdgeDepth: { value: 1 }, uEdge: { value: 0 }, uDark: { value: false }, uEdgeStep: { value: new Vector2() }, uWeight: { value: 1 }, uSmooth: { value: false },
  } satisfies Record<string, IUniform>
  private readonly screen: Mesh<BufferGeometry, RawShaderMaterial>
  private readonly materials: Record<'occlusion' | 'blur' | 'shade' | 'present' | 'accumulate', RawShaderMaterial>

  constructor(private readonly renderer: WebGLRenderer, private readonly atoms: Atoms, private readonly overlay: Overlay) {
    const pass = (fragmentShader: string): RawShaderMaterial => new RawShaderMaterial({
      glslVersion: GLSL3, vertexShader: SCREEN_VERTEX, fragmentShader, uniforms: this.uniforms, depthTest: false, depthWrite: false, blending: NoBlending,
    })
    this.materials = { occlusion: pass(OCCLUSION_FRAGMENT), blur: pass(BLUR_FRAGMENT), shade: pass(SHADE_FRAGMENT), present: pass(PRESENT_FRAGMENT), accumulate: pass(PRESENT_FRAGMENT) }
    // A running average: new * alpha + old * (1 - alpha).
    Object.assign(this.materials.accumulate, { transparent: true, blending: CustomBlending, blendSrc: ConstantAlphaFactor, blendDst: OneMinusConstantAlphaFactor })
    const triangle = new BufferGeometry()
    triangle.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3))
    this.screen = new Mesh(triangle, this.materials.present)
    this.screen.frustumCulled = false
    this.overlay.uniforms.uUnproject.value = this.uniforms.uUnproject.value
  }

  /** One frame straight to `output`, edges smoothed in place. */
  quick(targets: Targets, tier: Tier, camera: ViewCamera, look: Look, output: WebGLRenderTarget | null): void {
    targets.fit(tier, false)
    const picture = this.shade(targets, tier, camera, look, 0)
    this.present(picture, output, tier.scale < 1 || look.devicePixelRatio < 3)
    this.drawOverlay(targets, camera, output, targets.width, targets.height, look)
  }

  /** Add sample `index` to the running average. Sample 0 starts a new one. */
  accumulate(targets: Targets, tier: Tier, camera: ViewCamera, look: Look, index: number): void {
    targets.fit(tier, true)
    const { width, height } = targets, [x, y] = jitter(index)
    camera.setViewOffset(width, height, x, y, width, height)
    const picture = this.shade(targets, tier, camera, look, index)
    this.drawOverlay(targets, camera, picture, picture.width, picture.height, look)
    camera.clearViewOffset()
    this.materials.accumulate.blendAlpha = 1 / (index + 1)
    this.uniforms.uColor.value = picture.texture
    this.uniforms.uSmooth.value = false
    this.uniforms.uWeight.value = 1
    this.draw(this.materials.accumulate, targets.average)
  }

  present(source: WebGLRenderTarget, output: WebGLRenderTarget | null, smooth: boolean): void {
    this.uniforms.uColor.value = source.texture
    this.uniforms.uTexel.value.set(1 / source.width, 1 / source.height)
    this.uniforms.uSmooth.value = smooth
    this.uniforms.uWeight.value = 1
    this.draw(this.materials.present, output)
  }

  dispose(): void {
    this.screen.geometry.dispose()
    for (const material of Object.values(this.materials)) material.dispose()
  }

  private draw(material: RawShaderMaterial, output: WebGLRenderTarget | null): void {
    this.screen.material = material
    this.renderer.setRenderTarget(output)
    this.renderer.render(this.screen, NO_CAMERA)
  }

  /** Draws the atoms and returns the target that holds them. Leaves their depth in `uDepth`, where the overlay finds it. */
  private shade(targets: Targets, tier: Tier, camera: ViewCamera, look: Look, sample: number): WebGLRenderTarget {
    return isSimple(tier) ? this.shadeSimply(targets.simple, camera, look) : this.shadeFully(targets, tier, camera, look, sample)
  }

  private shadeSimply(target: WebGLRenderTarget, camera: ViewCamera, look: Look): WebGLRenderTarget {
    const { uniforms: u, renderer, atoms } = this, perspective = camera.type === 'PerspectiveCamera', [r, g, b] = look.background, alpha = look.backgroundAlpha
    atoms.prepare('simple', target.height * camera.projectionMatrix.elements[5]! / 2, perspective)
    atoms.setFog(look.fog, look.fogStart, look.fogEnd, fogAmount(look))
    renderer.setRenderTarget(target)
    renderer.setClearColor(new Color(r * alpha, g * alpha, b * alpha), alpha)
    renderer.clear()
    renderer.render(atoms.scene, camera)
    u.uDepth.value = target.depthTexture
    u.uUnproject.value.copy(camera.projectionMatrixInverse)
    return target
  }

  private shadeFully(targets: Targets, { scale, taps, occlusionScale }: Tier, camera: ViewCamera, look: Look, sample: number): WebGLRenderTarget {
    const { uniforms: u, renderer } = this, { surfaces, occlusion, blurred, shaded } = targets
    const perspective = camera.type === 'PerspectiveCamera', perUnit = surfaces.height * camera.projectionMatrix.elements[5]! / 2
    this.atoms.prepare('color', perUnit, perspective)
    renderer.setRenderTarget(surfaces)
    renderer.setClearColor(0, 0)
    renderer.clear()
    renderer.render(this.atoms.scene, camera)

    u.uDepth.value = surfaces.depthTexture
    u.uColor.value = surfaces.textures[0]
    u.uNormal.value = surfaces.textures[1]
    u.uUnproject.value.copy(camera.projectionMatrixInverse)
    u.uPerspective.value = perspective
    u.uTaps.value = taps
    u.uTurn.value = sample * 0.618034 % 1
    u.uPixels.value = perUnit * occlusionScale
    u.uMaxPixels.value = 70 * look.devicePixelRatio * scale * occlusionScale
    u.uTexel.value.set(1 / occlusion.width, 1 / occlusion.height)
    this.draw(this.materials.occlusion, occlusion)
    u.uTolerance.value = look.atomSize * 0.8
    u.uOcclusion.value = occlusion.texture
    u.uStep.value.set(1 / occlusion.width, 0)
    this.draw(this.materials.blur, blurred)
    u.uOcclusion.value = blurred.texture
    u.uStep.value.set(0, 1 / occlusion.height)
    this.draw(this.materials.blur, occlusion)

    u.uOcclusion.value = occlusion.texture
    u.uBackground.value.set(...look.background)
    u.uBackgroundAlpha.value = look.backgroundAlpha
    u.uFog.value.set(...look.fog)
    u.uFogStart.value = look.fogStart
    u.uFogEnd.value = look.fogEnd
    u.uFogAmount.value = fogAmount(look)
    u.uDark.value = look.dark
    // On atoms a few pixels wide the outline would be all that is left of them.
    const span = look.atomSize * perUnit / (perspective ? Math.max(1, (look.fogStart + look.fogEnd) / 2) : 1) / (look.devicePixelRatio * scale)
    u.uEdge.value = (look.dark ? 0.55 : 0.42) * Math.min(1, Math.max(0, (span - 1.2) / 4))
    u.uEdgeDepth.value = look.atomSize
    const thickness = Math.max(1, look.devicePixelRatio * scale * 0.7)
    u.uEdgeStep.value.set(thickness / surfaces.width, thickness / surfaces.height)
    this.draw(this.materials.shade, shaded)
    return shaded
  }

  private drawOverlay(targets: Targets, camera: ViewCamera, output: WebGLRenderTarget | null, width: number, height: number, look: Look): void {
    const { uniforms: u, mesh } = this.overlay
    if (mesh.geometry.instanceCount === 0) return
    const { uViewport } = u, offset = camera.view?.enabled ? camera.view : null
    u.uDepth.value = this.uniforms.uDepth.value as never
    u.uResolution.value.set(width, height)
    u.uRatio.value = width / uViewport.value.x
    u.uShift.value.set(-(offset?.offsetX ?? 0) / u.uRatio.value, (offset?.offsetY ?? 0) / u.uRatio.value)
    u.uPerspective.value = camera.type === 'PerspectiveCamera'
    u.uPixels.value = uViewport.value.y * camera.projectionMatrix.elements[5]! / 2
    u.uBias.value = look.atomSize * 0.05
    this.renderer.setRenderTarget(output)
    this.renderer.render(mesh, camera)
  }
}
