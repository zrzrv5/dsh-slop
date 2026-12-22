import type { OpenTrajectory } from '@dsh-slop/workbench-contract'
import { createTrajectoryOpener, type TrajectoryOpener } from './open.ts'

export { TrajectoryFormatError } from './errors.ts'
export { createTrajectoryOpener, type TrajectoryLimits, type TrajectoryOpener } from './open.ts'

let shared: TrajectoryOpener | undefined

/** Open a trajectory with the default limits, which all trajectories opened this way share. */
export const openTrajectory: OpenTrajectory = async (sources, options) => await (shared ??= createTrajectoryOpener()).open(sources, options)
