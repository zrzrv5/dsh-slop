/** What `slop_structure_view` measured. The Agent reads it as text and the Chat card shows the same numbers. */
import type { TrajectoryFormat, TrajectoryNotice } from '@dsh-slop/workbench-contract'

export const STRUCTURE_TOOL = 'slop_structure_view'

export interface StructureView {
  readonly machineId: string
  readonly machineName: string
  readonly path: string
  readonly parts?: readonly string[]
  readonly elements?: readonly string[]
  /** The folder that the card's link opens. */
  readonly folder: string
  readonly caption?: string
  readonly format: TrajectoryFormat
  readonly files: readonly string[]
  /** From 1, as the viewer counts. */
  readonly frame: number
  readonly step?: number
  /** `complete` is false while the file is still being read; more frames may follow. */
  readonly frames: { readonly found: number; readonly complete: boolean }
  readonly atomCount: number
  readonly composition: readonly { readonly label: string; readonly element?: string; readonly count: number }[]
  /** `angstrom`, or `unknown` when the file uses other units. */
  readonly lengthUnit: 'angstrom' | 'unknown'
  readonly cell?: {
    readonly lengths: readonly number[]
    readonly angles?: readonly number[]
    readonly volume: number
    readonly periodic: readonly boolean[]
  }
  /** g/cm³ */
  readonly density?: number
  readonly minimumDistance?: {
    readonly distance: number
    readonly atoms: readonly { readonly id: number; readonly label: string }[]
    /** The nearest atom is a periodic image of the same atom. */
    readonly ownImage: boolean
  }
  readonly notices: readonly TrajectoryNotice[]
}

/** The card also gets the version of each file, to notice later that one changed. The Agent does not. */
export interface StructureCard { readonly view: StructureView; readonly versions: readonly string[] }

/** Where the tool's presentation data holds the card. */
export const CARD_KEY = 'slopStructure'

