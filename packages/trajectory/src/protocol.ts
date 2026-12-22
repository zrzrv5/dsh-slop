/** Messages between the Host thread and `worker.ts`. Text, checkpoints and atom lists are shared memory, so sending them copies nothing. */
import type { Cell, TrajectoryFormat } from '@dsh-slop/workbench-contract'
import type { ErrorMessage } from './errors.ts'
import type { AtomList, DecodedFrame, ParsedFrame } from './frame.ts'
import type { DeepmdParts } from './formats/deepmd.ts'
import type { FrameFacts } from './formats/table.ts'
import type { Checkpoint } from './inflate.ts'
import type { ClosestPair } from './closest-pair.ts'

export type StreamFormat = Exclude<TrajectoryFormat, 'deepmd-npy'>

/** Where one frame is, in uncompressed bytes. */
export interface FrameRange {
  readonly start: number
  readonly end: number
  readonly step?: number
  /** Set when the text at `start` does not describe the frame by itself. `atoms` is an index into the source's atom lists. */
  readonly facts?: Omit<FrameFacts, 'atoms'> & { readonly atoms: number }
}

export type IndexRequest =
  | { readonly kind: 'open'; readonly format?: StreamFormat; readonly elements?: readonly string[]; readonly checkpoints: number }
  | { readonly kind: 'source'; readonly name: string; readonly size: number; readonly deepmd?: DeepmdParts }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly last: boolean }

export type IndexReply =
  | { readonly kind: 'format'; readonly format: StreamFormat; readonly gzip: boolean }
  | { readonly kind: 'first'; readonly frame: Omit<ParsedFrame, 'atoms'>; readonly atoms: AtomList }
  /** One per `bytes` request, in order. */
  | {
    readonly kind: 'batch'
    readonly frames: readonly FrameRange[]
    readonly atoms: readonly AtomList[]
    /** `thin` means: drop every second checkpoint recorded so far. */
    readonly checkpoints: readonly (Checkpoint | 'thin')[]
    /** Compressed bytes that the indexed text needed. */
    readonly consumed: number
    /** After the last bytes of a source: whether it stopped inside a frame. */
    readonly end?: { readonly cut: boolean }
  }
  | { readonly kind: 'failed'; readonly error: ErrorMessage }

/** How to turn one frame's bytes into a frame. */
export type Codec =
  | { readonly kind: 'lammps-dump' | 'lammps-data' | 'vasp-poscar'; readonly elements?: readonly string[] }
  | { readonly kind: 'rows' | 'line'; readonly facts: FrameFacts }
  | { readonly kind: 'npy'; readonly itemSize: 4 | 8; readonly facts: FrameFacts }

export interface DecodeRequest {
  readonly kind: 'decode'
  readonly source: string
  readonly codec: Codec
  /** Source bytes in order, starting at `from`. */
  readonly bytes: readonly Uint8Array[]
  readonly from: number
  readonly checkpoint?: Checkpoint
  readonly start: number
  readonly end: number
  readonly base: AtomList
}

export interface ClosestRequest { readonly kind: 'closest'; readonly positions: Float32Array; readonly cell?: Cell }

export type DecodeReply =
  | { readonly kind: 'frame'; readonly frame: DecodedFrame }
  | { readonly kind: 'closest'; readonly pair: ClosestPair | undefined }
  | { readonly kind: 'failed'; readonly error: ErrorMessage }
