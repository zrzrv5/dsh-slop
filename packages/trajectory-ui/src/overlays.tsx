/** Things drawn over the canvas that follow the camera, and the readout of selected atoms. */
import type { AtomView, Cell, MeasureDistance, Topology, ViewDirection } from '@dsh-slop/workbench-contract'
import { useLayoutEffect, useRef, type ReactElement, type RefObject } from 'react'
import { cameraAxes } from './camera.ts'
import { CellLabeler, paintLabels, withoutLabelRoom, type CellLabel } from './cell-labels.ts'
import { IconButton } from './controls.tsx'
import { decimalsFor, distanceError } from './format.ts'
import { usePlayer } from './hooks.ts'
import { CloseIcon } from './icons.tsx'
import type { Messages } from './messages.ts'
import type { TrajectoryPlayer } from './player.ts'
import { atomId, defaultSpeciesStyle } from './species.ts'
import { drawnAt } from './still.ts'
import type { ViewSettings } from './state.ts'
import css from './viewer.module.css'

type Vector = readonly [number, number, number]
const positionOf = (positions: Float32Array, atom: number): Vector => [positions[atom * 3] ?? 0, positions[atom * 3 + 1] ?? 0, positions[atom * 3 + 2] ?? 0]

const KNOBS = [['x', 0, 1], ['y', 1, 1], ['z', 2, 1], ['-x', 0, -1], ['-y', 1, -1], ['-z', 2, -1]] as const

/** Shows how the model is turned. Pressing an axis looks along it; the View row in the controls does the same by keyboard. */
export function Gizmo({ view, onLook }: { readonly view: AtomView; readonly onLook: (direction: ViewDirection) => void }): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return
    const knobs = [...element.querySelectorAll('button')], lines = [...element.querySelectorAll('line')]
    const update = (): void => {
      const { right, up, eye } = cameraAxes(view.camera)
      KNOBS.forEach(([, axis, sign], index) => {
        const x = right[axis] * sign * 22, y = -up[axis] * sign * 22, near = eye[axis] * sign, knob = knobs[index]!
        knob.style.transform = `translate(${x}px, ${y}px)`
        knob.style.zIndex = String(Math.round(10 + near * 8))
        knob.style.opacity = String(sign > 0 ? 0.8 + 0.2 * near : 0.45 + 0.25 * near)
        if (sign > 0) { lines[index]!.setAttribute('x2', String(32 + x)); lines[index]!.setAttribute('y2', String(32 + y)) }
      })
    }
    update()
    return view.on('camera', update)
  }, [view])
  return (
    <div className={css.gizmo} ref={root} aria-hidden="true">
      <svg viewBox="0 0 64 64">{(['x', 'y', 'z'] as const).map(axis => <line key={axis} data-axis={axis} x1="32" y1="32" x2="32" y2="32" />)}</svg>
      {KNOBS.map(([direction, axis, sign]) => (
        <button key={direction} type="button" tabIndex={-1} data-axis={'xyz'[axis]} data-negative={sign < 0 || undefined} onClick={() => { onLook(direction) }}>{sign > 0 ? 'XYZ'[axis] : ''}</button>
      ))}
    </div>
  )
}

/** Filled by `paintLabels`. The Data section has the same numbers as text. */
export const LabelSpans = (): ReactElement => <div className={css.lengths} aria-hidden="true"><span hidden /><span hidden /><span hidden /></div>

const sameCell = (a: Cell | undefined, b: Cell | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.vectors.every((value, i) => value === b.vectors[i]) && a.origin.every((value, i) => value === b.origin[i]))

/** The lengths of the cell beside its edges. They follow the camera, and the frame when its cell differs. */
export function CellLabels({ view, player, unit, shown }: { readonly view: AtomView; readonly player: TrajectoryPlayer; readonly unit: string; /** Receives what is on screen, for a copied image. */ readonly shown?: RefObject<readonly CellLabel[]> }): ReactElement {
  const root = useRef<HTMLDivElement>(null), drawn = useRef<Cell>(undefined)
  useLayoutEffect(() => {
    const names = root.current?.querySelector('div')
    if (root.current === null || names == null) return
    const element = root.current, labeler = new CellLabeler()
    const { frame: first } = player.getSnapshot()
    // A new player has no frame yet, while the old picture is still up.
    if (first !== undefined) drawn.current = first.cell
    const update = (): void => {
      const cell = drawn.current, labels = cell === undefined ? [] : labeler.place(cell, point => view.locate(point), { width: element.clientWidth, height: element.clientHeight, insets: withoutLabelRoom(view.style.insets) }, unit)
      if (shown !== undefined) shown.current = labels
      paintLabels(names, labels)
    }
    const onFrame = (): void => {
      const { frame } = player.getSnapshot()
      if (frame === undefined || sameCell(frame.cell, drawn.current)) return
      drawn.current = frame.cell
      update()
    }
    update()
    const offs = [view.on('camera', update), player.subscribe(onFrame)]
    return () => {
      for (const off of offs) off()
      if (shown !== undefined) shown.current = []
    }
  }, [view, player, unit, shown])
  return <div className={css.marks} ref={root}><LabelSpans /></div>
}

export interface SelectionProps {
  readonly player: TrajectoryPlayer
  readonly topology: Topology
  readonly selection: readonly number[]
  readonly settings: ViewSettings
  readonly unit: string
  readonly measureDistance: MeasureDistance
  readonly t: Messages
}

/** Numbers beside the selected atoms and a line between two of them. */
export function SelectionMarks({ view, player, selection, settings, measureDistance }: Pick<SelectionProps, 'player' | 'selection' | 'settings' | 'measureDistance'> & { readonly view: AtomView }): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return
    const tags = [...element.querySelectorAll('span')], line = element.querySelector('line')!
    const update = (): void => {
      const points = selection.map(atom => view.project(atom)), { frame } = player.getSnapshot()
      tags.forEach((tag, index) => {
        const point = points[index]
        tag.hidden = point == null
        if (point != null) tag.style.transform = `translate(${point[0]}px, ${point[1]}px)`
      })
      let direct = false
      if (selection.length === 2 && frame !== undefined) {
        const [a, b] = selection.map(atom => positionOf(frame.positions, atom)) as [Vector, Vector]
        const p = drawnAt(a, frame.cell, settings.wrap), q = drawnAt(b, frame.cell, settings.wrap)
        // A line across the whole cell would not show the distance that was measured to the nearest image.
        direct = Math.abs(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) - measureDistance(a, b, frame.cell)) < 0.01
      }
      const [from, to] = points
      line.style.display = direct && from != null && to != null ? '' : 'none'
      if (from != null && to != null) {
        line.setAttribute('x1', String(from[0])); line.setAttribute('y1', String(from[1]))
        line.setAttribute('x2', String(to[0])); line.setAttribute('y2', String(to[1]))
      }
    }
    update()
    const offs = [view.on('camera', update), player.subscribe(update)]
    return () => { for (const off of offs) off() }
  }, [view, player, selection, settings.wrap, measureDistance])
  return (
    <div className={css.marks} ref={root} aria-hidden="true">
      <svg><line /></svg>
      {selection.map((atom, index) => <span key={atom}><i>{index + 1}</i></span>)}
    </div>
  )
}

export function SelectionCard({ player, topology, selection, settings, unit, measureDistance, t, onClear }: SelectionProps & { readonly onClear: () => void }): ReactElement | null {
  const frame = usePlayer(player, s => s.frame)
  if (frame === undefined) return null
  const points = selection.map(atom => positionOf(frame.positions, atom)), decimals = decimalsFor(frame.tolerance)
  const [a, b] = points
  const distance = a === undefined || b === undefined ? undefined : measureDistance(a, b, frame.cell)
  const crosses = distance !== undefined && Math.hypot(a![0] - b![0], a![1] - b![1], a![2] - b![2]) - distance > 0.001
  return (
    <div className={css.selection} role="group" aria-label={t.selection}>
      <table>
        <tbody>
          {selection.map((atom, index) => {
            const type = topology.types[atom] ?? 0, species = topology.species[type]
            const color = species === undefined ? 'currentColor' : settings.colors[species.label] ?? defaultSpeciesStyle(species, type).color
            return (
              <tr key={atom}>
                <td className={css.order}>{index + 1}</td>
                <th scope="row"><i style={{ background: color }} />{species?.label}<span>#{atomId(topology, atom)}</span></th>
                {points[index]!.map((value, axis) => <td key={axis}><small>{'xyz'[axis]}</small>{value.toFixed(decimals)}</td>)}
              </tr>
            )
          })}
        </tbody>
      </table>
      {distance !== undefined && (
        <p className={css.distance}>
          <span>{t.distance}</span>
          <output>{distance.toFixed(decimalsFor(distanceError(frame.tolerance)))}{unit === '' ? '' : ` ${unit}`}</output>
          {crosses && <small>{t.acrossBoundary}</small>}
        </p>
      )}
      <IconButton className={css.clear} label={t.clearSelection} onClick={onClear}><CloseIcon size={14} /></IconButton>
    </div>
  )
}
