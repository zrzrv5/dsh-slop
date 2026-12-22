import type { AtomViewStyle, CameraState, ClipPlane, MachineIoErrorCode, Representation, Topology, TrajectoryClient } from '@dsh-slop/workbench-contract'
import { speciesStyles, type SpeciesOverrides } from './species.ts'

export type ViewerErrorCode = MachineIoErrorCode
  | 'unreadable' // Recognised as a trajectory, but its contents do not parse.
  | 'no-frames'

/** Where the trajectory is on its way from file to screen. */
export type TrajectorySource =
  | { readonly status: 'empty' }
  | { readonly status: 'loading'; readonly bytesRead?: number; readonly bytesTotal?: number }
  | { readonly status: 'error'; readonly code: ViewerErrorCode; /** Technical detail, shown small. */ readonly detail?: string }
  | { readonly status: 'ready'; readonly client: TrajectoryClient }

/** What a person can change about the picture. */
export interface ViewSettings extends SpeciesOverrides {
  readonly representation: Representation
  readonly radiusScale: number
  readonly showCell: boolean
  readonly wrap: boolean
  readonly clip: ClipPlane | null
}

/** Enough to reopen a viewer where another one left off. Plain data, safe to store as JSON. */
export interface ViewerState {
  readonly frame: number
  readonly settings: ViewSettings
  readonly camera?: CameraState
}

export const defaultSettings: ViewSettings = { representation: 'spheres', radiusScale: 1, showCell: true, wrap: true, clip: null, colors: {}, hidden: [] }

export type Theme = 'light' | 'dark'

export function viewStyle(settings: ViewSettings, topology: Topology, theme: Theme, background: string | null): Omit<AtomViewStyle, 'insets' | 'showAxes' | 'quality'> {
  const { representation, radiusScale, showCell, wrap, clip } = settings
  return { representation, radiusScale, showCell, wrap, clip, theme, background, species: speciesStyles(topology, settings) }
}
