/** Plain coordinate tables whose atoms and cell are already known: VASP and DeePMD. */
import type { Cell } from '@dsh-slop/workbench-contract'
import { IncompleteError, TrajectoryFormatError } from '../errors.ts'
import type { AtomList, ParsedFrame } from '../frame.ts'
import { cursor, readNumber, tokenAt, type TextSpan } from '../text.ts'

/** Everything about a frame except its coordinates. */
export interface FrameFacts {
  readonly atoms: AtomList
  readonly cell?: Cell
  /** Coordinates are fractions of the cell vectors. */
  readonly fractional?: boolean
  /** Factor for each Cartesian axis, as in a scaled POSCAR. */
  readonly scale?: readonly [number, number, number]
  readonly step?: number
  readonly scalars?: Readonly<Record<string, number>>
}

export function withFacts(positions: Float32Array, { atoms, cell, step, scalars }: FrameFacts): ParsedFrame {
  return {
    positions, atoms, ...(cell === undefined ? {} : { cell }), ...(step === undefined ? {} : { step }), ...(scalars === undefined ? {} : { scalars }),
  }
}

/** One atom per line: three numbers, then anything. Returns the index after the last atom line. */
export function parseRows(span: TextSpan, at: number, facts: FrameFacts, positions: Float32Array): number {
  const { buf, to, base, source } = span, count = facts.atoms.types.length
  const [sx, sy, sz] = facts.scale ?? [1, 1, 1]
  const [ax, ay, az, bx, by, bz, cx, cy, cz] = facts.fractional === true && facts.cell !== undefined ? facts.cell.vectors : [sx, 0, 0, 0, sy, 0, 0, 0, sz]
  const read = (row: number, from: number): number => {
    const value = readNumber(buf, from)
    if (value - value !== 0) throw new TrajectoryFormatError(source, `atom line ${row + 1}: expected three coordinates, found ${tokenAt(buf, cursor)}`, { byte: base + cursor })
    return value
  }
  for (let row = 0; row < count; row++) {
    if (at >= to) throw new IncompleteError(source, `expected ${count} atom lines, found ${row}`, { byte: base + at })
    const x = read(row, at), y = read(row, cursor), z = read(row, cursor)
    positions[row * 3] = x * ax + y * bx + z * cx
    positions[row * 3 + 1] = x * ay + y * by + z * cy
    positions[row * 3 + 2] = x * az + y * bz + z * cz
    at = cursor
    while (buf[at] !== 10) at++
    at++
  }
  return at
}

export function parseTable(span: TextSpan, facts: FrameFacts): ParsedFrame {
  const positions = new Float32Array(facts.atoms.types.length * 3)
  parseRows(span, span.from, facts, positions)
  return withFacts(positions, facts)
}

/** DeePMD `coord.raw`: all coordinates of one frame on one line. */
export function parseNumberLine(span: TextSpan, facts: FrameFacts): ParsedFrame {
  const { buf, base, source } = span, positions = new Float32Array(facts.atoms.types.length * 3)
  let at = span.from
  for (let i = 0; i < positions.length; i++) {
    const value = readNumber(buf, at)
    if (value - value !== 0) {
      throw new TrajectoryFormatError(source, `expected ${positions.length} coordinates on one line (3 for each of the ${positions.length / 3} atoms), found ${tokenAt(buf, cursor)} after ${i}`, { byte: base + cursor })
    }
    positions[i] = value
    at = cursor
  }
  for (; buf[at] !== 10; at++) {
    if (buf[at]! > 32) throw new TrajectoryFormatError(source, `found more than the expected ${positions.length} coordinates on one line`, { byte: base + at })
  }
  return withFacts(positions, facts)
}
