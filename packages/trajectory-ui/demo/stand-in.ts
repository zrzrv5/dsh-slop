/** Canvas 2D stand-in for the three.js view, for machines without WebGL: `?renderer=2d`. Not shipped. */
import type { AtomPick, AtomView, AtomViewEvents, AtomViewStyle, CameraState, Cell, CreateAtomView, Frame, MeasureDistance, Topology, ViewDirection } from '@dsh-slop/workbench-contract'
import { basis, corners, drawnAt, drawStill, fitProjection, invert, type Projection } from '../src/still.ts'

type Vector = readonly [number, number, number]
const dot = (a: Vector, b: Vector): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const DIRECTIONS: Record<ViewDirection, Vector> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1], '-x': [-1, 0, 0], '-y': [0, -1, 0], '-z': [0, 0, -1], iso: [0.52, -0.77, 0.4] }

export const createStandIn: CreateAtomView = (canvas, initial) => {
  const context = canvas.getContext('2d')!
  let style: AtomViewStyle = { representation: 'spheres', radiusScale: 1, species: [], showCell: true, showAxes: false, wrap: true, clip: null, insets: { top: 0, right: 0, bottom: 0, left: 0 }, quality: 'auto', background: null, theme: 'light', ...initial }
  let topology: Topology | undefined, frame: Frame | undefined, selection: readonly number[] = [], width = 1, height = 1, ratio = 1, queued: number | undefined, disposed = false
  let camera: CameraState = { position: [52, -77, 40], target: [0, 0, 0], up: [0, 0, 1], zoom: 1, projection: 'orthographic' }, unit = 4
  const listeners = { camera: new Set<(value: CameraState) => void>(), context: new Set<(value: 'ready' | 'lost') => void>() }
  const projection = (): Projection => ({ ...basis([camera.position[0] - camera.target[0], camera.position[1] - camera.target[1], camera.position[2] - camera.target[2]], camera.up), target: camera.target, scale: unit * camera.zoom })
  const render = (): void => {
    queued = undefined
    if (disposed || frame === undefined || topology === undefined) return
    const view = projection(), image = context.createImageData(canvas.width, canvas.height)
    drawStill(image, frame, topology, style, { ...view, scale: view.scale * ratio })
    context.putImageData(image, 0, 0)
    if (style.background !== null) { context.globalCompositeOperation = 'destination-over'; context.fillStyle = style.background; context.fillRect(0, 0, canvas.width, canvas.height); context.globalCompositeOperation = 'source-over' }
    context.lineWidth = 2 * ratio
    context.strokeStyle = style.theme === 'dark' ? '#fff' : '#111'
    for (const atom of selection) {
      const at = api.project(atom)
      if (at === null) continue
      context.beginPath(); context.arc(at[0] * ratio, at[1] * ratio, Math.max(5, (style.species[topology.types[atom]!]?.radius ?? 1) * style.radiusScale * view.scale + 2) * ratio, 0, 7); context.stroke()
    }
  }
  const later = (): void => { queued ??= requestAnimationFrame(render) }
  const setCamera = (next: CameraState): void => { camera = next; later(); for (const listener of listeners.camera) listener(next) }
  const place = (atom: number): Vector | undefined => frame === undefined ? undefined : drawnAt([frame.positions[atom * 3]!, frame.positions[atom * 3 + 1]!, frame.positions[atom * 3 + 2]!], frame.cell, style.wrap)
  const api: AtomView = {
    setTopology(next) { topology = next; later() },
    setFrame(next) { frame = next; later() },
    setStyle(patch) { style = { ...style, ...patch }; later() },
    get style() { return style },
    setSelection(atoms) { selection = atoms; later() },
    async pick(x, y): Promise<AtomPick | null> {
      if (frame === undefined || topology === undefined) return null
      const view = projection()
      let best: AtomPick | null = null, depth = -Infinity
      for (let atom = 0; atom < topology.atomCount; atom++) {
        const species = style.species[topology.types[atom]!], at = api.project(atom)
        if (species?.visible !== true || at === null) continue
        const reach = Math.max(4, species.radius * style.radiusScale * view.scale), off = Math.hypot(at[0] - x, at[1] - y), point = place(atom)!
        const near = dot(point, view.eye) + Math.sqrt(Math.max(0, reach * reach - off * off)) / view.scale
        if (off <= reach && near > depth) { depth = near; best = { atom, position: point } }
      }
      return best
    },
    locate(point) {
      const view = projection(), p: Vector = [point[0] - view.target[0], point[1] - view.target[1], point[2] - view.target[2]]
      return [width / 2 + dot(p, view.right) * view.scale, height / 2 - dot(p, view.up) * view.scale]
    },
    project(atom) {
      const point = place(atom), at = point === undefined ? null : api.locate(point)
      return at === null || at[0] < 0 || at[1] < 0 || at[0] > width || at[1] > height ? null : at
    },
    fit() {
      if (frame === undefined) return
      const eye: Vector = [camera.position[0] - camera.target[0], camera.position[1] - camera.target[1], camera.position[2] - camera.target[2]], { insets } = style
      const fitted = fitProjection(frame, Math.max(60, width - insets.left - insets.right), Math.max(60, height - insets.top - insets.bottom), 1.5, eye), lift = (insets.top - insets.bottom) / 2 / fitted.scale, slide = (insets.right - insets.left) / 2 / fitted.scale
      const target = [0, 1, 2].map(axis => fitted.target[axis]! + fitted.up[axis]! * lift + fitted.right[axis]! * slide) as [number, number, number], reach = corners(frame).length * 20
      unit = fitted.scale
      setCamera({ ...camera, zoom: 1, target, position: [target[0] + fitted.eye[0] * reach, target[1] + fitted.eye[1] * reach, target[2] + fitted.eye[2] * reach] })
    },
    look(direction) {
      const eye = DIRECTIONS[direction], up: Vector = Math.abs(eye[2]) === 1 ? [0, 1, 0] : [0, 0, 1]
      setCamera({ ...camera, up, position: [camera.target[0] + eye[0] * 100, camera.target[1] + eye[1] * 100, camera.target[2] + eye[2] * 100] })
      api.fit()
    },
    get camera() { return camera },
    set camera(next) { setCamera(next) },
    resize(w, h, dpr) { width = w; height = h; ratio = Math.max(dpr, 2); canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio); render() },
    async capture() { render(); return await new Promise((resolve, reject) => { canvas.toBlob(blob => { if (blob === null) reject(new Error('No image')); else resolve(blob) }) }) },
    on<K extends keyof AtomViewEvents>(event: K, listener: (value: AtomViewEvents[K]) => void) {
      const set = listeners[event] as unknown as Set<(value: AtomViewEvents[K]) => void>
      set.add(listener)
      return () => { set.delete(listener) }
    },
    dispose() { disposed = true; if (queued !== undefined) cancelAnimationFrame(queued) },
  }
  const pointers = new Map<number, readonly [number, number]>()
  canvas.style.touchAction = 'none'
  canvas.addEventListener('pointerdown', event => { canvas.setPointerCapture(event.pointerId); pointers.set(event.pointerId, [event.clientX, event.clientY]) })
  canvas.addEventListener('pointermove', event => {
    const from = pointers.get(event.pointerId)
    if (from === undefined || pointers.size > 1) return
    pointers.set(event.pointerId, [event.clientX, event.clientY])
    const view = projection(), dx = (event.clientX - from[0]) * 0.012, dy = (event.clientY - from[1]) * 0.012
    const eye = [0, 1, 2].map(axis => view.eye[axis]! - view.right[axis]! * dx + view.up[axis]! * dy) as unknown as Vector
    setCamera({ ...camera, up: view.up, position: [camera.target[0] + eye[0] * 100, camera.target[1] + eye[1] * 100, camera.target[2] + eye[2] * 100] })
  })
  for (const end of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(end, event => { pointers.delete(event.pointerId) })
  canvas.addEventListener('wheel', event => { event.preventDefault(); setCamera({ ...camera, zoom: camera.zoom * Math.exp(-event.deltaY * 0.002) }) }, { passive: false })
  Object.assign(canvas, { loseContext: (state: 'ready' | 'lost') => { for (const listener of listeners.context) listener(state) } })
  return api
}

export const measureStandIn: MeasureDistance = (a, b, cell?: Cell) => {
  const d: [number, number, number] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]], inverse = cell === undefined ? undefined : invert(cell)
  if (cell === undefined || inverse === undefined) return Math.hypot(...d)
  let best = Infinity
  const v = cell.vectors, f = inverse.map((row, axis) => cell.periodic[axis] ? Math.round(dot(d, row)) : 0)
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
    const n = [i, j, k].map((shift, axis) => cell.periodic[axis] ? f[axis]! + shift : 0) as [number, number, number]
    best = Math.min(best, Math.hypot(...[0, 1, 2].map(axis => d[axis]! - n[0] * v[axis]! - n[1] * v[axis + 3]! - n[2] * v[axis + 6]!)))
  }
  return best
}
