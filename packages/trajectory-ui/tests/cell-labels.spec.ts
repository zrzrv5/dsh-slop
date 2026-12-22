import type { Cell } from '@dsh-slop/workbench-contract'
import { describe, expect, it } from 'vitest'
import { CellLabeler } from '../src/cell-labels.ts'
import { basis, cellCorners } from '../src/still.ts'

type Vector = readonly [number, number, number]
const dot = (a: Vector, b: Vector): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

const cell = (vectors: number[]): Cell => ({ vectors, origin: [0, 0, 0], periodic: [true, true, true] }) as unknown as Cell
const CUBE = cell([10, 0, 0, 0, 10, 0, 0, 0, 10]), AREA = { width: 600, height: 600 }

/** An orthographic view of the cell's centre. */
function look(box: Cell, eye: Vector, scale = 20) {
  const axes = basis(eye), corners = cellCorners(box), middle = [0, 1, 2].map(k => corners.reduce((sum, corner) => sum + corner[k]!, 0) / 8) as unknown as Vector
  return (point: readonly [number, number, number]): [number, number] => {
    const p: Vector = [point[0] - middle[0], point[1] - middle[1], point[2] - middle[2]]
    return [300 + dot(p, axes.right) * scale, 300 - dot(p, axes.up) * scale]
  }
}
const around = (degrees: number): Vector => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180), 0.5]

describe('lengths beside the cell', () => {
  it('stand outside the outline from any side, clear of each other', () => {
    for (let angle = 0; angle < 360; angle += 7) {
      const project = look(CUBE, around(angle)), labels = new CellLabeler().place(CUBE, project, AREA, 'Å')
      const reach = Math.max(...cellCorners(CUBE).map(corner => Math.abs(project(corner)[0] - 300)))
      expect(labels.length).toBeGreaterThanOrEqual(2)
      for (const { axis, x, y } of labels) expect(axis === 2 ? Math.abs(x - 300) > reach : y > 300, `axis ${axis} at ${angle}°`).toBe(true)
    }
  })

  it('leave out an edge that points at the viewer, and an unknown unit', () => {
    expect(new CellLabeler().place(CUBE, look(CUBE, [0.02, 0.02, 1]), AREA, '').map(({ text }) => text)).toEqual(['a 10.00', 'b 10.00'])
  })

  it('leave out edges too short to read, and all of them behind the camera', () => {
    expect(new CellLabeler().place(CUBE, look(CUBE, around(30), 3), AREA, 'Å')).toEqual([])
    expect(new CellLabeler().place(CUBE, () => null, AREA, 'Å')).toEqual([])
  })

  it('do not jump while the model shakes around an even view', () => {
    const labeler = new CellLabeler(), places = [44, 46, 44, 46].map(angle => labeler.place(CUBE, look(CUBE, around(angle)), AREA, 'Å').find(({ axis }) => axis === 2)!.x)
    expect(Math.max(...places) - Math.min(...places)).toBeLessThan(20)
  })

  it('give the length of the edge in a skewed cell', () => {
    const skewed = cell([10, 0, 0, 6, 8, 0, 0, 0, 12])
    expect(new CellLabeler().place(skewed, look(skewed, around(20)), AREA, 'Å').map(({ text }) => text)).toEqual(expect.arrayContaining(['b 10.00 Å', 'c 12.00 Å']))
  })
})
