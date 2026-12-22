/** Loaded with the first structure on screen, because three.js is large. */
import { createAtomView, measureDistance } from '@dsh-slop/atom-view'
import { TrajectoryFigure, TrajectoryViewer } from '@dsh-slop/trajectory-ui'

export { createAtomView, measureDistance, TrajectoryFigure, TrajectoryViewer }
export interface ViewerModule {
  readonly createAtomView: typeof createAtomView
  readonly measureDistance: typeof measureDistance
  readonly TrajectoryFigure: typeof TrajectoryFigure
  readonly TrajectoryViewer: typeof TrajectoryViewer
}
