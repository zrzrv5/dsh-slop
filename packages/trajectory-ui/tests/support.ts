import type { AtomPick, AtomView, AtomViewStyle, CameraState, CreateAtomView, Frame, TrajectoryClient, TrajectoryProgress } from '@dsh-slop/workbench-contract'
import { vi } from 'vitest'

/** Lets settled promises run their callbacks. */
export const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }

export interface FakeView { readonly canvas: HTMLCanvasElement; readonly frames: number[]; readonly selections: (readonly number[])[]; style: AtomViewStyle; camera: CameraState; disposed: boolean; hit: AtomPick | null; fits: number; animated: boolean | undefined; captures: number }

/** Records what the UI asks of a renderer. Like WebGL, a canvas can host one view in its life. */
export function fakeRenderer(): { readonly create: CreateAtomView; readonly views: FakeView[]; readonly live: () => FakeView[]; readonly mostAtOnce: () => number } {
  let most = 0
  const views: FakeView[] = [], live = (): FakeView[] => views.filter(view => !view.disposed), used = new WeakSet<HTMLCanvasElement>()
  const create: CreateAtomView = (canvas, initial) => {
    if (used.has(canvas)) throw new Error('This canvas already hosted a view')
    used.add(canvas)
    const listeners = new Set<(camera: CameraState) => void>()
    const record: FakeView = { canvas, frames: [], selections: [], style: initial as AtomViewStyle, camera: { position: [10, 0, 0], target: [0, 0, 0], up: [0, 0, 1], zoom: 1, projection: 'orthographic' }, disposed: false, hit: null, fits: 0, animated: undefined, captures: 0 }
    views.push(record)
    most = Math.max(most, live().length)
    const view: AtomView = {
      setTopology() {}, setFrame(frame) { record.frames.push(frame.index) }, setStyle(patch) { record.style = { ...record.style, ...patch } },
      get style() { return record.style },
      setSelection(atoms) { record.selections.push(atoms) },
      async pick() { return record.hit }, project: () => [5, 5], locate: ([x, y, z]) => [600 + 4 * (x - y), 400 + 2 * (x + y) - 4 * z], fit(options) { record.fits += 1; record.animated = options?.animate }, look() {},
      get camera() { return record.camera },
      set camera(next) { record.camera = next; for (const listener of listeners) listener(next) },
      resize() {}, async capture() { record.captures += 1; return new Blob(['x'], { type: 'image/png' }) },
      on: () => () => {}, dispose() { record.disposed = true },
    }
    return view
  }
  return { create, views, live, mostAtOnce: () => most }
}

const storage = new Map<string, string>()
/** What the page kept in this browser. */
export const stored = (): string[] => [...storage.values()]

export const intersections: ((visible: boolean) => void)[] = []

/** Browser parts that jsdom lacks. Elements report the given size. */
export function installBrowser(size: { readonly width: number; readonly height: number } = { width: 1200, height: 800 }): void {
  intersections.length = 0
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} unobserve(): void {} })
  vi.stubGlobal('IntersectionObserver', class {
    readonly #tell: (visible: boolean) => void
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.#tell = visible => { callback([{ isIntersecting: visible }]) } }
    observe(): void { intersections.push(this.#tell) }
    disconnect(): void { const at = intersections.indexOf(this.#tell); if (at >= 0) intersections.splice(at, 1) }
  })
  storage.clear()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) } })
  vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), size))
  Object.assign(Element.prototype, { scrollIntoView() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    readonly pointerId: number; readonly pointerType: string; readonly isPrimary: boolean
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 1; this.pointerType = init.pointerType ?? 'mouse'; this.isPrimary = init.isPrimary ?? true }
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(size.width)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(size.height)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  Object.assign(Element.prototype, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false })
  Object.assign(URL, { createObjectURL: () => 'blob:picture', revokeObjectURL() {} })
}

/** A client whose frames arrive only when the test says so. */
export function manualClient(frames: number, bytesPerFrame = 1200): { readonly client: TrajectoryClient; readonly open: () => number[]; readonly asked: number[]; readonly aborted: number[]; deliver(index: number): Promise<void>; reject(index: number): Promise<void>; progress(patch: Partial<TrajectoryProgress>): void; link(value: 'live' | 'lost'): void } {
  const waiting = new Map<number, { resolve(frame: Frame): void; reject(error: Error): void }>(), asked: number[] = [], aborted: number[] = []
  const onProgress = new Set<(value: TrajectoryProgress) => void>(), onLink = new Set<(value: 'live' | 'lost') => void>()
  let progress: TrajectoryProgress = { bytesRead: 100, bytesTotal: 100, indexedFrames: frames, estimatedFrames: frames, complete: true, notices: [], sourceStarts: [] }, link: 'live' | 'lost' = 'live'
  const client: TrajectoryClient = {
    header: { format: 'lammps-dump', sources: ['Run.dump.gz'], lengthUnit: 'angstrom', topology: { atomCount: 1, types: Uint16Array.of(0), species: [{ label: 'Li', element: 'Li' }] } },
    get progress() { return progress }, get link() { return link },
    onProgress(listener) { onProgress.add(listener); return () => { onProgress.delete(listener) } },
    onLink(listener) { onLink.add(listener); return () => { onLink.delete(listener) } },
    frame(index, signal) {
      asked.push(index)
      return new Promise((resolve, reject) => {
        waiting.set(index, { resolve, reject })
        signal?.addEventListener('abort', () => { aborted.push(index); waiting.delete(index); reject(new Error('aborted')) })
      })
    },
    close() {},
  }
  return {
    client, asked, aborted, open: () => [...waiting.keys()],
    async deliver(index) { const held = waiting.get(index); waiting.delete(index); held?.resolve({ index, step: index * 10, positions: new Float32Array(bytesPerFrame / 4) }); await flush() },
    async reject(index) { const held = waiting.get(index); waiting.delete(index); held?.reject(new Error('damaged')); await flush() },
    progress(patch) { progress = { ...progress, ...patch }; for (const listener of onProgress) listener(progress) },
    link(value) { link = value; for (const listener of onLink) listener(value) },
  }
}
