/** The header shared by POSCAR, CONTCAR and XDATCAR: https://www.vasp.at/wiki/index.php/POSCAR */
import type { Cell } from '@dsh-slop/workbench-contract'
import { namedSpecies, numberedSpecies, type AtomList, type KeyedSpecies, type ParsedFrame } from '../frame.ts'
import { LineReader, MAX_ATOMS, quote, words, type TextSpan } from '../text.ts'
import { parseRows, withFacts } from './table.ts'

export interface VaspHeader {
  readonly cell: Cell
  readonly scale: readonly [number, number, number]
  /** Absent for VASP 4 files, which give counts only. */
  readonly symbols?: readonly string[]
  readonly counts: readonly number[]
}

/** Read the comment, scale, lattice, symbols and counts. Throws `IncompleteError` when the text stops first. */
export function readVaspHeader(reader: LineReader): VaspHeader {
  reader.require('a comment line')
  const scaleLine = reader.require('a scale factor')
  const factors = reader.numbers(scaleLine, words(scaleLine).length >= 3 && words(scaleLine).slice(0, 3).every(word => Number.isFinite(Number(word))) ? 3 : 1, 'a scale factor')
  const rows = [0, 1, 2].flatMap(() => reader.numbers(reader.require('three lattice vectors'), 3, 'a lattice vector of three numbers'))
  let [sx, sy, sz] = factors.length === 3 ? factors as [number, number, number] : [factors[0]!, factors[0]!, factors[0]!]
  if (factors.length === 1 && sx < 0) {
    // A negative factor is minus the cell volume.
    const [a, b, c, d, e, f, g, h, i] = rows as [number, number, number, number, number, number, number, number, number]
    const volume = Math.abs(a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g))
    sx = sy = sz = Math.cbrt(-sx / volume)
  }
  if (![sx, sy, sz].every(factor => Number.isFinite(factor) && factor > 0)) reader.fail(`expected a scale factor that gives a cell with volume, found ${quote(scaleLine)}`)
  const vectors = rows.map((value, i) => value * [sx, sy, sz][i % 3]!) as unknown as Cell['vectors']

  let line = reader.require('element symbols or atom counts'), symbols: string[] | undefined
  if (!/^\s*\d/u.test(line)) {
    // `Li_sv` and `Li/3f8a…` name the potential; the element comes first.
    symbols = words(line).map(word => word.replace(/[_/].*$/u, ''))
    line = reader.require('atom counts')
  }
  const tokens = words(line), stop = tokens.findIndex(word => !/^\d+$/u.test(word))
  const counts = (stop < 0 ? tokens : tokens.slice(0, stop)).map(Number)
  const total = counts.reduce((sum, count) => sum + count, 0)
  if (counts.length === 0 || total === 0 || total > MAX_ATOMS) reader.fail(`expected atom counts per element, found ${quote(line)}`)
  if (symbols !== undefined && symbols.length !== counts.length) reader.fail(`expected one count for each of ${symbols.join(' ')}, found ${quote(line)}`)
  return { cell: { vectors, origin: [0, 0, 0], periodic: [true, true, true] }, scale: [sx, sy, sz], counts, ...(symbols === undefined ? {} : { symbols }) }
}

/** Atoms listed group by group. A symbol that appears twice is one species. */
export function groupedAtoms(counts: readonly number[], symbols: readonly string[] | undefined, elements: readonly string[] | undefined): AtomList {
  const species: KeyedSpecies[] = [], types = new Uint16Array(counts.reduce((sum, count) => sum + count, 0))
  let at = 0
  counts.forEach((count, group) => {
    const entry = symbols === undefined ? numberedSpecies(group + 1, elements) : namedSpecies(symbols[group]!)
    let index = species.findIndex(({ key }) => key === entry.key)
    if (index < 0) index = species.push(entry) - 1
    types.fill(index, at, at += count)
  })
  return { species, types }
}

export function parsePoscar(span: TextSpan, elements?: readonly string[]): ParsedFrame {
  const reader = new LineReader(span), header = readVaspHeader(reader)
  let mode = reader.require('"Direct" or "Cartesian"')
  if (/^\s*s/iu.test(mode)) mode = reader.require('"Direct" or "Cartesian" after "Selective dynamics"')
  if (!/^\s*[dck]/iu.test(mode)) reader.fail(`expected "Direct" or "Cartesian", found ${quote(mode)}`)
  const facts = { atoms: groupedAtoms(header.counts, header.symbols, elements), cell: header.cell, scale: header.scale, fractional: /^\s*d/iu.test(mode) }
  const positions = new Float32Array(facts.atoms.types.length * 3)
  // Velocities and predictor-corrector data may follow in a CONTCAR.
  parseRows(span, reader.at, facts, positions)
  return withFacts(positions, facts)
}
