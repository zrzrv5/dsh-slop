/** Framework-free renderer. Implemented by `@dsh-slop/atom-view`; driven by `@dsh-slop/trajectory-ui`. */
import type { Cell, Frame, Topology } from './trajectory.ts'

export type Representation = 'spheres' | 'ball-and-stick' | 'points'
export type ViewDirection = 'x' | 'y' | 'z' | '-x' | '-y' | '-z' | 'iso'
export type Quality = 'auto' | 'high' | 'fast'

export interface SpeciesStyle {
  /** `#rrggbb`. */
  readonly color: string
  /** Å before `radiusScale`. */
  readonly radius: number
  readonly visible: boolean
}

export interface ClipPlane {
  /** Fractional axis of the cell, or of the bounds when there is no cell. */
  readonly axis: 'a' | 'b' | 'c'
  readonly min: number
  readonly max: number
}

/** CSS pixels of the canvas covered by floating controls. */
export interface ViewInsets {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
}

export interface AtomViewStyle {
  readonly representation: Representation
  readonly radiusScale: number
  readonly species: readonly SpeciesStyle[]
  readonly showCell: boolean
  readonly showAxes: boolean
  /** Wrap drawn positions into the cell. Data and measurements are unaffected. */
  readonly wrap: boolean
  /** Null draws everything. */
  readonly clip: ClipPlane | null
  /** `fast` draws one pixel per CSS pixel with simple shading. `auto` comes to the same shading by itself where the GPU cannot keep up. */
  readonly quality: Quality
  /** `#rrggbb`, or null for a transparent canvas. */
  readonly background: string | null
  readonly theme: 'light' | 'dark'
  /** `fit` and the axis indicator use the area left uncovered. Default 0 on every side. Changing it does not move the camera. */
  readonly insets: ViewInsets
}

export interface AtomPick {
  /** Index in topology order. */
  readonly atom: number
  readonly position: readonly [number, number, number]
}

export interface CameraState {
  readonly position: readonly [number, number, number]
  readonly target: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly zoom: number
  readonly projection: 'orthographic' | 'perspective'
}

export interface AtomViewEvents {
  /** Fires for user input, programmatic changes, each step of an animated `fit` or `look`, and after a resize. */
  camera: CameraState
  /** `lost` after a WebGL context loss; `ready` once the view has restored itself. */
  context: 'ready' | 'lost'
}

/**
 * The view handles pointer input on its canvas: drag to rotate, wheel or pinch to zoom, right-drag or two fingers to pan.
 * It attaches no keyboard handlers; the UI owns keys and drives `camera` and `look`.
 */
export interface AtomView {
  /** Replace atoms and cell. Keeps the camera unless `fit` is true. */
  setTopology(topology: Topology, options?: { readonly fit?: boolean }): void
  /** Draw a frame. Cheap enough to call at display rate; the latest call wins. */
  setFrame(frame: Frame): void
  setStyle(style: Partial<AtomViewStyle>): void
  readonly style: AtomViewStyle
  /** Highlighted atoms, in measurement order. */
  setSelection(atoms: readonly number[]): void
  /** CSS pixels from the canvas's top left. Resolves to the front-most visible atom. */
  pick(x: number, y: number): Promise<AtomPick | null>
  /** CSS pixel position of an atom for HTML labels, or null when off screen. */
  project(atom: number): readonly [number, number] | null
  /** CSS pixel position of a point in Å, also beyond the canvas. Null behind the camera or while the view has no size. */
  locate(point: readonly [number, number, number]): readonly [number, number] | null
  fit(options?: { readonly animate?: boolean }): void
  look(direction: ViewDirection, options?: { readonly animate?: boolean }): void
  camera: CameraState
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void
  /** PNG of the current view. */
  capture(options?: { readonly scale?: number; readonly transparent?: boolean }): Promise<Blob>
  on<K extends keyof AtomViewEvents>(event: K, listener: (value: AtomViewEvents[K]) => void): () => void
  /**
   * Releases the WebGL context at once so another view can start.
   * The canvas cannot host another view afterwards: mount a new `<canvas>`, also for React StrictMode's second mount.
   */
  dispose(): void
}

/** @throws Error when the browser cannot provide WebGL2. */
export type CreateAtomView = (canvas: HTMLCanvasElement, style?: Partial<AtomViewStyle>) => AtomView

/** Å distance; the nearest periodic image is used along periodic axes when a cell is given. */
export type MeasureDistance = (a: readonly [number, number, number], b: readonly [number, number, number], cell?: Cell) => number
