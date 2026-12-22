import type { CreateAtomView } from '@dsh-slop/workbench-contract'
import { AtomRenderer } from './view.ts'

export const createAtomView: CreateAtomView = (canvas, style) => new AtomRenderer(canvas, style)
export { measureDistance } from './cell.ts'
