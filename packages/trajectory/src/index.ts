import type { OpenTrajectory } from '@dsh-slop/workbench-contract'
import type { SummarizeStructure } from './summary.ts'
import { createTrajectoryOpener, type TrajectoryOpener } from './open.ts'

export { TrajectoryFormatError } from './errors.ts'
export { createTrajectoryOpener, type TrajectoryLimits, type TrajectoryOpener } from './open.ts'
export type { StructureSummary, SummarizeStructure } from './summary.ts'

let shared: TrajectoryOpener | undefined

/** Open a trajectory with the default limits, which all trajectories opened this way share. */
export const openTrajectory: OpenTrajectory = (sources, options) => opener().open(sources, options)

/** Measure one frame on the threads that `openTrajectory` uses. */
export const summarizeStructure: SummarizeStructure = (topology, frame, options) => opener().summarizeStructure(topology, frame, options)

function opener(): TrajectoryOpener { return shared ??= createTrajectoryOpener() }
