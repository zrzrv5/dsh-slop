/** Deterministic trajectory for UI and renderer work. No file, Host or Machine is involved. */
import type { Frame, TrajectoryClient, TrajectoryHeader, TrajectoryNotice, TrajectoryProgress } from './trajectory.ts'

export interface MockTrajectoryOptions {
  readonly atoms?: number
  readonly frames?: number
  /** Frames indexed per second while loading. `Infinity` is complete at once. */
  readonly loadRate?: number
  /** Milliseconds before each frame resolves. */
  readonly latency?: number
  readonly triclinic?: boolean
  readonly notices?: readonly TrajectoryNotice[]
  /** Stop indexing with an error at this frame. Needs a finite `loadRate`. */
  readonly failAt?: number
}

export function mockTrajectory(options: MockTrajectoryOptions = {}): TrajectoryClient & { setLink(link: 'live' | 'lost'): void } {
  const { atoms = 4000, frames = 200, loadRate = Infinity, latency = 0, triclinic = false, notices = [], failAt } = options
  const side = Math.ceil(Math.cbrt(atoms)), spacing = 2.8, edge = side * spacing, tilt = triclinic ? edge * 0.25 : 0
  const types = Uint16Array.from({ length: atoms }, (_, i) => [2, 0, 2, 1, 2, 0, 2, 3][(i * 7 + Math.floor(i / side)) % 8]!)
  const header: TrajectoryHeader = {
    format: 'lammps-dump', sources: ['Run.dump.gz', 'Run.part1.dump.gz'], lengthUnit: 'angstrom',
    topology: { atomCount: atoms, types, species: ['Na', 'Si', 'Cl', 'O'].map(element => ({ label: element, element })) },
  }
  const bytesTotal = atoms * frames * 14
  const at = (count: number): TrajectoryProgress => ({
    bytesRead: Math.round(bytesTotal * count / frames), bytesTotal, indexedFrames: count, estimatedFrames: frames,
    complete: count === frames, notices: count === frames ? notices : [], sourceStarts: count > frames * 0.9 ? [Math.ceil(frames * 0.9)] : [],
  })
  let progress = at(loadRate === Infinity ? frames : 1), link: 'live' | 'lost' = 'live'
  const progressListeners = new Set<(value: TrajectoryProgress) => void>(), linkListeners = new Set<(value: 'live' | 'lost') => void>()
  const timer = progress.complete ? undefined : setInterval(() => {
    if (link === 'lost') return
    progress = at(Math.min(frames, failAt ?? frames, progress.indexedFrames + Math.max(1, Math.round(loadRate / 20))))
    if (progress.indexedFrames === failAt && !progress.complete) progress = { ...progress, failure: { source: header.sources[0]!, message: 'Unexpected data at byte 1024' } }
    for (const listener of progressListeners) listener(progress)
    if (progress.complete || progress.failure !== undefined) clearInterval(timer)
  }, 50)
  const build = (index: number): Frame => {
    const positions = new Float32Array(atoms * 3), t = index / 12
    for (let i = 0; i < atoms; i++) {
      const x = i % side, y = Math.floor(i / side) % side, z = Math.floor(i / side / side), shake = types[i] === 0 ? 0.7 : 0.25
      const py = (y + 0.5) * spacing + shake * Math.cos(t * 1.3 + i * 1.7)
      positions[i * 3] = (x + 0.5) * spacing + shake * Math.sin(t + i * 2.3) + tilt * py / edge
      positions[i * 3 + 1] = py
      positions[i * 3 + 2] = (z + 0.5) * spacing + shake * Math.sin(t * 0.8 + i * 0.9)
    }
    return { index, step: index * 10_000, positions, cell: { vectors: [edge, 0, 0, tilt, edge, 0, 0, 0, edge], origin: [0, 0, 0], periodic: [true, true, true] } }
  }
  return {
    header,
    get progress() { return progress },
    get link() { return link },
    onProgress(listener) { progressListeners.add(listener); return () => { progressListeners.delete(listener) } },
    onLink(listener) { linkListeners.add(listener); return () => { linkListeners.delete(listener) } },
    setLink(value) { link = value; for (const listener of linkListeners) listener(value) },
    async frame(index, signal) {
      signal?.throwIfAborted()
      if (!Number.isSafeInteger(index) || index < 0 || index >= frames) throw new RangeError(`Frame ${index} is outside 0..${frames - 1}`)
      if (latency > 0) await new Promise(resolve => setTimeout(resolve, latency))
      signal?.throwIfAborted()
      if (progress.failure !== undefined && index >= progress.indexedFrames) throw new Error(progress.failure.message)
      return build(index)
    },
    close() { clearInterval(timer); progressListeners.clear(); linkListeners.clear() },
  }
}
