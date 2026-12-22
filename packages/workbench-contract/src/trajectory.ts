/** Trajectory data. Produced by `@dsh-slop/trajectory`, drawn by `@dsh-slop/atom-view`. Lengths are Å unless `lengthUnit` says otherwise. */
import type { ByteSource } from './machine-io.ts'

/** Row vectors a, b, c as nine numbers, plus the origin. Triclinic cells need no special case. */
export interface Cell {
  readonly vectors: readonly [number, number, number, number, number, number, number, number, number]
  readonly origin: readonly [number, number, number]
  readonly periodic: readonly [boolean, boolean, boolean]
}

export interface Species {
  /** Element symbol when known, otherwise the source's type label such as `1`. */
  readonly label: string
  readonly element?: string
}

/** Values shared by every frame until a frame says otherwise. */
export interface Topology {
  readonly atomCount: number
  readonly species: readonly Species[]
  /** Index into `species` for each atom, in display order. */
  readonly types: Uint16Array
  /** Source atom ids in display order. Absent means 1..N. */
  readonly ids?: Uint32Array
}

export interface Frame {
  readonly index: number
  /** Simulation step from the source, when it has one. */
  readonly step?: number
  /** Cartesian xyz, `atomCount * 3`, in topology order and as stored: never silently wrapped. */
  readonly positions: Float32Array
  /** Largest error in Å that transport added to any one coordinate. Absent when positions are as the reader produced them. */
  readonly tolerance?: number
  readonly cell?: Cell
  /** Present only when this frame's atoms differ from the trajectory's topology. */
  readonly topology?: Topology
  /** Per-frame values such as energy, by name. */
  readonly scalars?: Readonly<Record<string, number>>
}

export type TrajectoryFormat =
  | 'lammps-dump' | 'lammps-data'
  | 'vasp-poscar' | 'vasp-xdatcar' | 'vasp-outcar'
  | 'deepmd-npy' | 'deepmd-raw'

export type TrajectoryNoticeCode =
  | 'truncated' // The source ends mid-frame; complete frames are kept.
  | 'joined' // A restart part continues the previous source.
  | 'overlap-skipped' // Restart frames already present were dropped.
  | 'assumed-elements' // Types have no element names in the source.
  | 'assumed-units'

export interface TrajectoryNotice {
  readonly code: TrajectoryNoticeCode
  readonly source: string
  readonly step?: number
}

export interface TrajectoryHeader {
  readonly format: TrajectoryFormat
  readonly sources: readonly string[]
  readonly topology: Topology
  readonly lengthUnit: 'angstrom' | 'unknown'
}

/** Indexing progress. Frames below `indexedFrames` can be read now, in any order. */
export interface TrajectoryProgress {
  readonly bytesRead: number
  readonly bytesTotal: number
  readonly indexedFrames: number
  /** Exact once `complete`; before that a projection, or undefined when none is sensible. */
  readonly estimatedFrames?: number
  readonly complete: boolean
  /** Set when indexing stopped early; `complete` stays false. Frames below `indexedFrames` stay readable, later ones reject with this error. */
  readonly failure?: { readonly source: string; readonly message: string }
  readonly notices: readonly TrajectoryNotice[]
  /** First frame of each source after the first, for timeline marks. */
  readonly sourceStarts: readonly number[]
}

export interface TrajectoryReader {
  readonly header: TrajectoryHeader
  readonly progress: TrajectoryProgress
  /** Called after every progress change; returns an unsubscribe function. */
  onProgress(listener: (progress: TrajectoryProgress) => void): () => void
  /** Waits for indexing to reach the frame. Rejects with RangeError past the end. */
  frame(index: number, signal?: AbortSignal): Promise<Frame>
  close(): Promise<void>
}

/** Resolves as soon as frame 0 is readable; indexing continues in the background. */
export type OpenTrajectory = (sources: readonly ByteSource[], options?: {
  readonly format?: TrajectoryFormat
  /** Element symbols by LAMMPS type order, when the source has none. */
  readonly elements?: readonly string[]
  readonly signal?: AbortSignal
}) => Promise<TrajectoryReader>

/** What the browser UI consumes. The Host implementation speaks the wire codec; tests use the mock. */
export interface TrajectoryClient {
  readonly header: TrajectoryHeader
  readonly progress: TrajectoryProgress
  onProgress(listener: (progress: TrajectoryProgress) => void): () => void
  frame(index: number, signal?: AbortSignal): Promise<Frame>
  /** Connection to the Host or Machine. Frames already held stay viewable while it is `lost`. */
  readonly link: 'live' | 'lost'
  onLink(listener: (link: 'live' | 'lost') => void): () => void
  close(): void
}
