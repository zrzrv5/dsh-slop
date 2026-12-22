import type { TrajectoryNoticeCode } from '@dsh-slop/workbench-contract'
import type { FileSnapshot } from './protocol.ts'

export const STRUCTURE_TOOL = 'slop_structure_view'

/** What `slop_structure_view` answers: only what opening the frame already tells. */
export interface StructureView {
  readonly path: string
  /** From 1, as the viewer counts. */
  readonly frame: number
  readonly step?: number
  /** `complete` is false while the file is still being read; more frames may follow. */
  readonly frames: { readonly found: number; readonly complete: boolean }
  readonly atomCount: number
  readonly types: readonly { readonly label: string; readonly count: number }[]
  readonly cell?: { readonly lengths: readonly number[]; readonly angles: readonly number[] }
  /** `angstrom`, or `unknown` when the file uses other units. */
  readonly lengthUnit: 'angstrom' | 'unknown'
  readonly notices: readonly TrajectoryNoticeCode[]
}

/** The answer and what the card in Chat needs besides it. The Agent does not see the rest. */
export interface StructureCard {
  readonly view: StructureView
  /** Absent for a file on the Host, in the Session's workspace. */
  readonly machine?: { readonly id: string; readonly name: string }
  readonly parts?: readonly string[]
  readonly elements?: readonly string[]
  /** The folder that the card opens. */
  readonly folder: string
  readonly caption?: string
  /** The state of each file, to show the same content later on. */
  readonly snapshot: readonly FileSnapshot[]
}

/** Where the tool's presentation data holds the card. */
export const CARD_KEY = 'slopStructure'
