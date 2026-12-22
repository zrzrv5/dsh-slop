/** `AtomView`: owns state, decides when to draw, and connects the camera, atoms, overlay and passes. */
import type { AtomPick, AtomView, AtomViewEvents, AtomViewStyle, CameraState, Frame, SpeciesStyle, Topology, ViewDirection } from '@dsh-slop/workbench-contract'
import { NearestFilter, WebGLRenderer, WebGLRenderTarget } from 'three'
import { Atoms, BOND_FACTOR } from './atoms.ts'
import { BondFinder } from './bonds.ts'
import { between, CameraRig, cameraAxes, fitTo, freeArea, isCameraState, lookFrom, type Viewport } from './camera.ts'
import { add, cellCorners, cellInverse, dot, latticeOf, minimumImage, sub, WRAP_EPSILON, type Vec3 } from './cell.ts'
import { Controls } from './controls.ts'
import { Overlay, toView } from './overlay.ts'
import { Pipeline, Targets, type Look, type ViewCamera } from './pipeline.ts'
import { boundsOf, clipped, drawn, enclosing, framingPoints, placementOf, REPRESENTATION_SCALE, storedAt, type Bounds, type Placement } from './placement.ts'
import { Governor, isSimple } from './quality.ts'
import { DEFAULT_STYLE, mergeStyle, rgb, speciesStyles, THEMES } from './style.ts'

/** A view that has not changed for this long is still and may sharpen. Longer than the gap between frames at 8 fps, and stretched where frames take longer than that. */
const SETTLE_MS = 140
const SETTLE_LIMIT_MS = 1500
const TRANSITION_MS = 320
const CAPTURE_SAMPLES = { full: 24, simple: 4 }
/** Keeps a capture's textures below about half a gigabyte. */
const CAPTURE_PIXELS = 16_000_000
const PICK_SLACK = { mouse: 2, touch: 10 }

const INITIAL_CAMERA = lookFrom({ position: [0, -10, 0], target: [0, 0, 0], up: [0, 0, 1], zoom: 1, projection: 'orthographic' }, 'iso')

interface Scene {
  readonly topology: Topology
  readonly frame: Frame
  readonly bounds: Bounds
  readonly placement: Placement
  readonly center: Vec3
  readonly radius: number
}

export class AtomRenderer implements AtomView {
  /** Cost of recent frames for the demo and tests. */
  readonly timing = { gpuMs: 0, scale: 1, taps: 0, samples: 0, frames: 0 }

  private readonly renderer: WebGLRenderer
  private readonly gl: WebGL2RenderingContext
  private readonly atoms: Atoms
  private readonly overlay = new Overlay()
  private readonly pipeline: Pipeline
  private readonly targets = new Targets(1, 1)
  private readonly pickTarget = new WebGLRenderTarget(1, 1, { minFilter: NearestFilter, magFilter: NearestFilter })
  private readonly rig = new CameraRig()
  private readonly controls: Controls
  private readonly governor = new Governor()
  private readonly bonds: BondFinder
  private readonly canAverage: boolean
  private readonly listeners = { camera: new Set<(value: CameraState) => void>(), context: new Set<(value: 'ready' | 'lost') => void>() }

  private current: AtomViewStyle
  private state = INITIAL_CAMERA
  private viewport: Viewport = { width: 0, height: 0 }
  /** Device pixels per CSS pixel: what the caller gave, and what the canvas uses. */
  private wantedRatio = 1
  private ratio = 1
  private selection: readonly number[] = []

  /** The trajectory's own topology; a frame may bring a different one for itself. */
  private base: Topology | null = null
  private shown: Topology | null = null
  private frame: Frame | null = null
  private scene: Scene | null = null
  private stale = { frame: false, species: false, placement: false, bonds: false }

  private request = 0
  private settle: ReturnType<typeof setTimeout> | undefined
  private dirty = false
  private movedAt = -Infinity
  /** Movement that has not been drawn yet, however long the GPU was busy. */
  private movement = false
  private requestedAt = 0
  private waited = 0
  private sample = 0
  private inFlight = 0
  private lastFinish = 0
  private lastMoving = -Infinity
  private transition: { from: CameraState; to: CameraState; start: number } | null = null
  private announce = false
  /** Still framed by the last `fit`, so a resize or `look` frames again. */
  private fitted = false
  private wantsFit = true
  private lost = false
  private disposed = false

  constructor(private readonly canvas: HTMLCanvasElement, style: Partial<AtomViewStyle> = {}) {
    this.current = mergeStyle(DEFAULT_STYLE, style)
    const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, powerPreference: 'high-performance' })
    if (gl === null) throw new Error('This browser cannot provide WebGL2')
    if (gl.isContextLost()) throw new Error('This canvas has already lost its WebGL context; use a new canvas')
    this.gl = gl
    this.renderer = new WebGLRenderer({ canvas, context: gl, alpha: true })
    this.renderer.autoClear = false
    // Three objects need no order, and sorting would measure every atom.
    this.renderer.sortObjects = false
    this.renderer.setPixelRatio(1)
    const extensions = this.enableExtensions()
    this.canAverage = extensions.average
    this.atoms = new Atoms(extensions.conservativeDepth, (gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array)[1] ?? 1)
    this.pipeline = new Pipeline(this.renderer, this.atoms, this.overlay)
    this.bonds = new BondFinder(bonds => { this.atoms.setBonds(bonds); this.redraw() })
    this.controls = new Controls(canvas, {
      viewport: () => this.viewport,
      camera: () => this.state,
      change: state => { this.transition = null; this.fitted = false; this.move(state) },
    })
    // three.js registered its own handlers first: they keep the context restorable and rebuild its state.
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
  }

  get style(): AtomViewStyle { return { ...this.current, species: this.species() } }
  get camera(): CameraState { return this.state }
  set camera(state: CameraState) {
    if (!isCameraState(state)) throw new RangeError('Camera needs finite values, a positive zoom, and a position away from its target')
    this.controls.stopGlide()
    this.transition = null
    this.fitted = false
    this.wantsFit = false
    this.move(state)
  }

  setTopology(topology: Topology, options: { readonly fit?: boolean } = {}): void {
    if (topology.types.length !== topology.atomCount) throw new RangeError(`Topology has ${topology.types.length} types for ${topology.atomCount} atoms`)
    if (topology.atomCount !== this.base?.atomCount) this.governor.reset()
    this.base = topology
    this.frame = null
    this.scene = null
    if (options.fit) this.wantsFit = true
    this.show(topology)
    this.redraw()
  }

  setFrame(frame: Frame): void {
    const topology = frame.topology ?? this.base
    if (topology === null) throw new Error('setTopology must come before the first frame')
    if (frame.positions.length !== topology.atomCount * 3) throw new RangeError(`Frame ${frame.index} has ${frame.positions.length / 3} atoms but its topology has ${topology.atomCount}`)
    if (topology !== this.shown) this.show(topology)
    this.frame = frame
    this.stale.frame = true
    this.motion()
  }

  setStyle(change: Partial<AtomViewStyle>): void {
    const before = this.current, next = this.current = mergeStyle(before, change)
    if (next.species !== before.species) this.stale.species = true
    if (next.wrap !== before.wrap || next.clip !== before.clip || next.radiusScale !== before.radiusScale) this.stale.placement = true
    if (next.representation !== before.representation) { this.stale.placement = true; this.governor.reset() }
    if (next.wrap !== before.wrap || next.representation !== before.representation) this.stale.bonds = true
    this.redraw()
    if (next.quality !== before.quality) { this.governor.reset(); this.fitCanvas() }
  }

  setSelection(atoms: readonly number[]): void {
    this.selection = [...atoms]
    this.redraw()
  }

  on<K extends keyof AtomViewEvents>(event: K, listener: (value: AtomViewEvents[K]) => void): () => void {
    const listeners = this.listeners[event] as Set<typeof listener>
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    if (this.disposed) return
    this.wantedRatio = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1
    this.fitCanvas(Math.max(0, cssWidth) || 0, Math.max(0, cssHeight) || 0)
  }

  private fitCanvas(width = this.viewport.width, height = this.viewport.height): void {
    const ratio = Math.min(this.wantedRatio, this.current.quality === 'fast' ? 1 : Infinity, this.renderer.capabilities.maxTextureSize / Math.max(1, width, height))
    if (width === this.viewport.width && height === this.viewport.height && ratio === this.ratio) return
    this.viewport = { width, height }
    this.ratio = ratio
    if (!this.visible) { cancelAnimationFrame(this.request); this.request = 0; return }
    this.targets.width = Math.max(1, Math.round(width * ratio))
    this.targets.height = Math.max(1, Math.round(height * ratio))
    this.renderer.setSize(this.targets.width, this.targets.height, false)
    if (this.fitted && this.transition === null) { this.wantsFit = true }
    // Things placed over the canvas have to move with it.
    this.announce = true
    this.motion()
    // Resizing cleared the canvas. Observers run after animation frames, so waiting for the next one would show a blank.
    if (!this.lost) { cancelAnimationFrame(this.request); this.request = 0; this.tick(performance.now()) }
  }

  fit({ animate = true }: { readonly animate?: boolean } = {}): void {
    this.controls.stopGlide()
    const target = this.framed(this.transition?.to ?? this.state)
    if (target === null) { this.wantsFit = true; return }
    this.travel(target, animate)
    this.fitted = true
  }

  look(direction: ViewDirection, { animate = true }: { readonly animate?: boolean } = {}): void {
    this.controls.stopGlide()
    const turned = lookFrom(this.transition?.to ?? this.state, direction)
    this.travel(this.fitted ? this.framed(turned) ?? turned : turned, animate)
  }

  async pick(x: number, y: number): Promise<AtomPick | null> {
    const scene = this.refresh()
    if (scene === null || !this.visible || this.lost || this.disposed) return null
    const { width, height } = this.targets, slack = Math.round((this.controls.lastPointer === 'touch' ? PICK_SLACK.touch : PICK_SLACK.mouse) * this.ratio), size = slack * 2 + 1
    const camera = this.aim(scene), left = Math.floor(x * this.ratio) - slack, top = Math.floor(y * this.ratio) - slack
    this.atoms.prepare('pick', height * camera.projectionMatrix.elements[5]! / 2, camera.type === 'PerspectiveCamera')
    camera.setViewOffset(width, height, left, top, size, size)
    this.pickTarget.setSize(size, size)
    this.renderer.setRenderTarget(this.pickTarget)
    this.renderer.setClearColor(0, 0)
    this.renderer.clear()
    this.renderer.render(this.atoms.scene, camera)
    camera.clearViewOffset()
    const pixels = new Uint8Array(size * size * 4)
    // Fails only when the context is lost while waiting.
    try { await this.renderer.readRenderTargetPixelsAsync(this.pickTarget, 0, 0, size, size, pixels) } catch { return null }
    let atom = -1, nearest = (slack + 0.5) ** 2
    for (let i = 0; i < size * size; i++) {
      const id = pixels[i * 4]! | pixels[i * 4 + 1]! << 8 | pixels[i * 4 + 2]! << 16, distance = (i % size - slack) ** 2 + (Math.floor(i / size) - slack) ** 2
      if (pixels[i * 4 + 3] !== 0 && id < scene.topology.atomCount && distance < nearest) { nearest = distance; atom = id }
    }
    return atom < 0 ? null : { atom, position: storedAt(scene.frame.positions, atom) }
  }

  locate(point: Vec3): readonly [number, number] | null {
    const { width, height } = this.viewport
    if (!this.visible || this.disposed) return null
    const { elements: p } = this.aim(this.scene).projectionMatrix, [x, y, z] = toView(point, this.state.position, cameraAxes(this.state)), w = p[11]! * z + p[15]!
    return w > 0 ? [((p[0]! * x + p[8]! * z + p[12]!) / w * 0.5 + 0.5) * width, (0.5 - (p[5]! * y + p[9]! * z + p[13]!) / w * 0.5) * height] : null
  }

  project(atom: number): readonly [number, number] | null {
    const scene = this.refresh(), point = scene === null || !this.visible ? null : this.place(scene, atom)
    const at = point === null ? null : this.locate(point)
    return at !== null && at[0] >= 0 && at[1] >= 0 && at[0] <= this.viewport.width && at[1] <= this.viewport.height ? at : null
  }

  async capture({ scale = 1, transparent }: { readonly scale?: number; readonly transparent?: boolean } = {}): Promise<Blob> {
    this.refresh()
    await this.bonds.settled()
    const scene = this.refresh()
    if (this.disposed) throw new Error('The view was disposed')
    if (this.lost) throw new Error('The WebGL context is lost')
    if (!this.visible) throw new Error('The view has no size')
    if (!(scale > 0) || !Number.isFinite(scale)) throw new RangeError(`Capture scale ${scale} is not a scale`)
    const { width, height } = this.targets, limit = this.renderer.capabilities.maxTextureSize
    const factor = Math.min(scale, limit / Math.max(width, height), Math.sqrt(CAPTURE_PIXELS / (width * height)))
    const targets = new Targets(Math.max(1, Math.round(width * factor)), Math.max(1, Math.round(height * factor)))
    const output = new WebGLRenderTarget(targets.width, targets.height, { minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false })
    const pixels = new Uint8ClampedArray(targets.width * targets.height * 4)
    try {
      const camera = this.aim(scene), look = this.lookOf(scene, this.ratio * factor, transparent)
      this.buildOverlay(scene, camera)
      const { tier } = this.governor.still(this.current.quality, this.ratio)
      if (this.canAverage) {
        for (let sample = 0; sample < CAPTURE_SAMPLES[isSimple(tier) ? 'simple' : 'full']; sample++) this.pipeline.accumulate(targets, tier, camera, look, sample)
        this.pipeline.present(targets.average, output, false)
      } else this.pipeline.quick(targets, tier, camera, look, output)
      await this.renderer.readRenderTargetPixelsAsync(output, 0, 0, targets.width, targets.height, pixels)
        .catch(() => { throw new Error('The WebGL context was lost during the capture') })
    } finally { targets.dispose(); output.dispose() }
    return encodePng(pixels, targets.width, targets.height)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    cancelAnimationFrame(this.request)
    clearTimeout(this.settle)
    this.controls.dispose()
    this.bonds.dispose()
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    for (const part of [this.atoms, this.overlay, this.pipeline, this.targets, this.pickTarget]) part.dispose()
    this.renderer.dispose()
    this.renderer.forceContextLoss()
    this.listeners.camera.clear()
    this.listeners.context.clear()
    this.base = this.shown = this.frame = this.scene = null
  }

  /** Draw now and wait for the GPU. For measurements only: it stalls the page. */
  measureFrame(kind: 'moving' | 'still'): number {
    const start = performance.now()
    this.draw(kind === 'moving', kind === 'still' ? 0 : null)
    this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, new Uint8Array(4))
    return performance.now() - start
  }

  private get visible(): boolean { return this.viewport.width > 0 && this.viewport.height > 0 }

  private species(): readonly SpeciesStyle[] { return speciesStyles(this.current, this.shown) }

  /** A restored context starts with every extension off, so this runs again then. */
  private enableExtensions(): { readonly average: boolean; readonly conservativeDepth: boolean } {
    const on = (name: string): boolean => this.gl.getExtension(name) !== null, half = on('EXT_color_buffer_half_float'), float = on('EXT_color_buffer_float')
    return { average: half || float, conservativeDepth: on('EXT_conservative_depth') }
  }

  private readonly onLost = (): void => {
    this.lost = true
    this.inFlight = 0
    cancelAnimationFrame(this.request)
    this.request = 0
    this.emit('context', 'lost')
  }

  private readonly onRestored = (): void => {
    this.lost = false
    this.enableExtensions()
    this.redraw()
    this.emit('context', 'ready')
  }

  private emit<K extends keyof AtomViewEvents>(event: K, value: AtomViewEvents[K]): void {
    for (const listener of [...this.listeners[event]] as ((value: AtomViewEvents[K]) => void)[]) listener(value)
  }

  private show(topology: Topology): void {
    this.shown = topology
    this.atoms.setTopology(topology)
    this.bonds.cancel()
    this.stale = { frame: this.frame !== null, species: true, placement: true, bonds: true }
  }

  private move(state: CameraState): void {
    this.state = state
    this.announce = true
    this.motion()
  }

  private travel(to: CameraState, animate: boolean): void {
    this.wantsFit = false
    if (!animate || this.controls.reducedMotion || this.scene === null) { this.transition = null; this.move(to); return }
    this.transition = { from: this.state, to, start: performance.now() }
    this.motion()
  }

  private framed(state: CameraState): CameraState | null {
    const scene = this.refresh()
    if (scene === null || !this.visible) return null
    return fitTo(state, framingPoints(scene.frame.positions, scene.bounds, scene.placement, this.current.showCell), this.largestRadius(), this.viewport, this.current.insets)
  }

  /** The picture is changing, so speed matters more than detail for a moment. */
  private motion(): void { this.movedAt = performance.now(); this.movement = true; this.redraw() }

  private redraw(): void {
    this.dirty = true
    this.schedule()
  }

  private schedule(): void {
    if (this.request !== 0 || this.disposed || this.lost || !this.visible) return
    this.requestedAt = performance.now()
    this.request = requestAnimationFrame(now => { this.request = 0; this.waited = performance.now() - this.requestedAt; this.tick(now) })
  }

  private tick(now: number): void {
    if (this.wantsFit) {
      const target = this.framed(this.state)
      if (target !== null) { this.wantsFit = false; this.fitted = true; this.move(target) }
    }
    if (this.transition !== null) {
      const { from, to, start } = this.transition, t = Math.min(1, Math.max(0, (now - start) / TRANSITION_MS))
      if (t === 1) this.transition = null
      this.move(between(from, to, 1 - (1 - t) ** 3))
    }
    if (this.announce) { this.announce = false; this.emit('camera', this.state) }
    if (this.disposed || this.lost) return
    // Never queue more than the GPU can finish: input would lag behind the picture.
    if (this.inFlight > 1) { this.schedule(); return }
    const settle = Math.min(SETTLE_LIMIT_MS, Math.max(SETTLE_MS, this.governor.pace * 2.5))
    const moving = this.movement || this.transition !== null || this.controls.active || performance.now() - this.movedAt < settle
    if (this.dirty) {
      this.dirty = false
      this.movement = false
      this.sample = 0
      if (moving) {
        this.draw(true, null)
        clearTimeout(this.settle)
        this.settle = setTimeout(() => { this.redraw() }, settle + 10)
      }
    }
    if (moving) { if (this.transition !== null) this.schedule(); return }
    const { samples } = this.governor.still(this.current.quality, this.ratio)
    if (this.sample >= samples) return
    this.draw(false, this.canAverage && samples > 1 ? this.sample : null)
    this.sample++
    if (this.canAverage && this.sample < samples) this.schedule()
    else this.sample = samples
  }

  private draw(moving: boolean, sample: number | null): void {
    const scene = this.refresh(), { quality } = this.current
    const tier = moving ? this.governor.moving(quality, this.ratio) : this.governor.still(quality, this.ratio).tier
    const camera = this.aim(scene), look = this.lookOf(scene, this.ratio), start = performance.now()
    if (sample === null || sample === 0) this.buildOverlay(scene, camera)
    if (sample === null) this.pipeline.quick(this.targets, tier, camera, look, null)
    else {
      this.pipeline.accumulate(this.targets, tier, camera, look, sample)
      this.pipeline.present(this.targets.average, null, sample < 3)
    }
    this.timing.scale = tier.scale
    this.timing.taps = tier.taps
    this.timing.samples = sample === null ? 0 : sample + 1
    this.timing.frames++
    if (moving) {
      const interval = start - this.lastMoving
      this.lastMoving = start
      this.time(start, ms => { this.governor.recordMoving(ms, interval) })
    } else this.time(start, ms => { this.governor.recordStill(ms) })
  }

  private time(start: number, done: (gpuMs: number) => void): void {
    const { gl } = this, fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    // Without a fence, the browser's own delay before drawing is the next best sign of a busy GPU.
    if (fence === null) { done(this.waited); return }
    gl.flush()
    this.inFlight++
    const poll = (): void => {
      if (this.disposed || this.lost) return
      const status = gl.clientWaitSync(fence, 0, 0)
      if (status === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 1); return }
      gl.deleteSync(fence)
      this.inFlight--
      const now = performance.now(), ms = status === gl.WAIT_FAILED ? this.waited : now - Math.max(start, this.lastFinish)
      this.lastFinish = now
      // A hidden page delays timers, which says nothing about the GPU.
      if (document.hidden) return
      this.timing.gpuMs = ms
      done(ms)
    }
    setTimeout(poll, 0)
  }

  /** Bring derived state up to date with the latest frame and style. */
  private refresh(): Scene | null {
    const { frame, shown: topology, stale, current: style } = this
    if (this.disposed || topology === null) return null
    if (stale.species) this.atoms.setSpecies(topology, this.species())
    if (frame === null) { stale.species = false; return this.scene = null }
    if (stale.frame) this.atoms.setPositions(frame.positions)
    if (stale.frame || stale.placement || stale.species || this.scene === null) {
      this.atoms.setRepresentation(style.representation, style.radiusScale)
      const { cell } = frame, contained = style.wrap && cell !== undefined && cell.periodic.every(Boolean) && cellInverse(cell) !== null
      // Atoms wrapped into the cell cannot leave it, so their own bounds do not matter.
      const bounds = (contained ? null : boundsOf(frame.positions)) ?? { low: [0, 0, 0], high: [0, 0, 0] }
      const placement = placementOf(cell, bounds, style)
      this.atoms.setPlacement(placement)
      this.scene = { topology, frame, bounds, placement, ...enclosing(bounds, placement, placement.wrap.every(Boolean), this.largestRadius()) }
    }
    if (style.representation === 'ball-and-stick' && (stale.frame || stale.bonds)) {
      const { cell, inverse, wrap } = this.scene.placement
      this.bonds.request({
        positions: frame.positions, types: topology.types, ...this.atoms.bonding(topology), factor: BOND_FACTOR, wrap: wrap.some(Boolean), epsilon: WRAP_EPSILON,
        cell: cell === null || inverse === null ? null : { vectors: cell.vectors, inverse: inverse.flat(), origin: cell.origin, periodic: cell.periodic },
      })
    } else if (stale.bonds) this.bonds.cancel()
    this.stale = { frame: false, species: false, placement: false, bonds: false }
    return this.scene
  }

  private radiusOf(style: SpeciesStyle | undefined): number {
    return style === undefined || !style.visible ? 0 : style.radius * this.current.radiusScale * REPRESENTATION_SCALE[this.current.representation]
  }

  private largestRadius(): number { return this.species().reduce((largest, style) => Math.max(largest, this.radiusOf(style)), 0) }

  /** Where an atom is drawn, or null when it is not. */
  private place({ topology, frame, placement }: Scene, atom: number): Vec3 | null {
    if (!Number.isInteger(atom) || atom < 0 || atom >= topology.atomCount || this.radiusOf(this.species()[topology.types[atom]!]) === 0) return null
    const point = drawn(placement, storedAt(frame.positions, atom))
    return point.every(Number.isFinite) && !clipped(placement, point) ? point : null
  }

  private aim(scene: Scene | null): ViewCamera { return this.rig.update(this.state, this.viewport, scene?.center ?? [0, 0, 0], scene?.radius ?? 1) }

  private lookOf(scene: Scene | null, devicePixelRatio: number, transparent = this.current.background === null): Look {
    const theme = THEMES[this.current.theme], background = rgb(this.current.background ?? theme.stage), radius = scene?.radius ?? 1
    const depth = dot(sub(this.state.position, scene?.center ?? [0, 0, 0]), cameraAxes(this.state).back)
    const sizes = this.species().map(style => this.radiusOf(style)).filter(size => size > 0)
    return {
      background, backgroundAlpha: transparent ? 0 : 1, fog: background, fogStart: depth - radius * 0.7, fogEnd: depth + radius, dark: this.current.theme === 'dark',
      atomSize: sizes.length === 0 ? 1 : sizes.reduce((a, b) => a + b, 0) / sizes.length, devicePixelRatio,
    }
  }

  private buildOverlay(scene: Scene | null, camera: ViewCamera): void {
    const { overlay, state, viewport, current: style } = this, axes = cameraAxes(state), theme = THEMES[style.theme]
    const near = camera.type === 'PerspectiveCamera' ? camera.near : null, local = (point: Vec3): Vec3 => toView(point, state.position, axes)
    overlay.uniforms.uViewport.value.set(viewport.width, viewport.height)
    overlay.clear()
    if (scene !== null) {
      const cell = scene.frame.cell
      if (style.showCell && cell !== undefined) {
        const corners = cellCorners(cell).map(local)
        for (let i = 0; i < 8; i++) for (const bit of [1, 2, 4]) if ((i & bit) === 0) overlay.line(corners[i]!, corners[i | bit]!, near, { color: theme.cell, alpha: 0.85, width: 1.1, hidden: 0 })
      }
      const species = this.species()
      for (const atom of new Set(this.selection)) {
        const point = this.place(scene, atom)
        if (point === null) continue
        const radius = this.radiusOf(species[scene.topology.types[atom]!])
        overlay.ring(local(point), radius, 2.2, { color: theme.ringEdge, alpha: 0.75, width: 5, hidden: 0.25 })
        overlay.ring(local(point), radius, 2.2, { color: theme.ring, width: 3, hidden: 0.45 })
      }
      this.buildMeasurement(scene, local, near)
    }
    if (style.showAxes) {
      const area = freeArea(viewport, style.insets), length = Math.min(30, area.width / 6, area.height / 6), inset = length + 20
      overlay.axes([area.x + inset - viewport.width / 2, viewport.height / 2 - (area.y + area.height - inset)], length, axes, theme.axes, style.background ?? theme.stage)
    }
    overlay.upload()
  }

  /** Two to four selected atoms describe a distance, angle or dihedral. More are just a selection. */
  private buildMeasurement(scene: Scene, local: (point: Vec3) => Vec3, near: number | null): void {
    const { selection } = this, { positions, cell } = scene.frame, theme = THEMES[this.current.theme]
    if (selection.length < 2 || selection.length > 4) return
    let from = this.place(scene, selection[0]!)
    if (from === null) return
    const lattice = cell === undefined ? null : latticeOf(cell)
    for (let i = 1; i < selection.length; i++) {
      const point = this.place(scene, selection[i]!)
      if (point === null) return
      const step = sub(storedAt(positions, selection[i]!), storedAt(positions, selection[i - 1]!))
      const to: Vec3 = add(from, lattice === null ? step : minimumImage(step, lattice))
      overlayLine(this.overlay, local(from), local(to), near, theme)
      // The nearest image may lie outside the cell, where no atom is drawn.
      if (Math.hypot(...sub(to, point)) > 0.01) this.overlay.ring(local(to), 0, 5, { color: theme.measure, width: 1.5 })
      from = to
    }
  }
}

function overlayLine(overlay: Overlay, a: Vec3, b: Vec3, near: number | null, theme: (typeof THEMES)[keyof typeof THEMES]): void {
  overlay.line(a, b, near, { color: theme.stage, alpha: 0.8, width: 4.5 })
  overlay.line(a, b, near, { color: theme.measure, width: 1.8, dash: 4 })
}

/** Rows arrive bottom first with colour multiplied by alpha; PNG wants neither. */
function encodePng(pixels: Uint8ClampedArray, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width; canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) throw new Error('This browser cannot encode the picture')
  const image = context.createImageData(width, height)
  for (let y = 0; y < height; y++) image.data.set(pixels.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4)
  for (let i = 0; i < image.data.length; i += 4) {
    const alpha = image.data[i + 3]!
    if (alpha !== 0 && alpha !== 255) for (let k = 0; k < 3; k++) image.data[i + k] = image.data[i + k]! * 255 / alpha
  }
  context.putImageData(image, 0, 0)
  return new Promise((resolve, reject) => { canvas.toBlob(blob => { if (blob === null) reject(new Error('This browser cannot encode the picture')); else resolve(blob) }, 'image/png') })
}
