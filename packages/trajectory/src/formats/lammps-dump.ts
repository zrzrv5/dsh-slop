/** LAMMPS text dumps, `dump custom` and `dump atom`: https://docs.lammps.org/dump.html */
import type { Cell } from '@dsh-slop/workbench-contract'
import { IncompleteError, TrajectoryFormatError } from '../errors.ts'
import { namedSpecies, numberedSpecies, orderByIds, type KeyedSpecies, type ParsedFrame } from '../frame.ts'
import { cursor, LineReader, nextLine, quote, readInteger, readNumber, tokenAt, words, type TextSpan } from '../text.ts'

export interface DumpHeader {
  readonly step: number
  readonly time?: number
  readonly units?: string
  readonly atoms: number
  readonly cell: Cell
  readonly columns: readonly string[]
  /** Index in the buffer of the first atom line. */
  readonly body: number
}

/** Undefined while the text stops before the end of the `ITEM: ATOMS` line. */
export function readDumpHeader(span: TextSpan): DumpHeader | undefined {
  const reader = new LineReader(span)
  let step: number | undefined, time: number | undefined, units: string | undefined, atoms: number | undefined, cell: Cell | undefined
  for (;;) {
    const line = reader.next()
    if (line === undefined) return undefined
    if (!line.startsWith('ITEM: ')) {
      if (line.trim() === '' && step === undefined) continue
      reader.fail(`expected an "ITEM:" line, found ${quote(line)}`)
    }
    const item = line.slice(6).trim()
    if (/^ATOMS\b/u.test(item)) {
      const columns = words(item).slice(1)
      if (step === undefined || atoms === undefined || cell === undefined) return reader.fail('"ITEM: ATOMS" comes before TIMESTEP, NUMBER OF ATOMS and BOX BOUNDS')
      if (columns.length === 0) reader.fail('"ITEM: ATOMS" names no columns; dumps from before 2010 are not supported')
      return { step, atoms, cell, columns, body: reader.at, ...(time === undefined ? {} : { time }), ...(units === undefined ? {} : { units }) }
    }
    if (item.startsWith('BOX BOUNDS')) {
      const rows: string[] = []
      while (rows.length < 3) {
        const row = reader.next()
        if (row === undefined) return undefined
        rows.push(row)
      }
      cell = readBox(reader, words(item).slice(2), rows)
      continue
    }
    if (!['TIMESTEP', 'NUMBER OF ATOMS', 'TIME', 'UNITS'].includes(item)) reader.fail(`expected an atom dump, found the section ${quote(line)}`)
    const value = reader.next()
    if (value === undefined) return undefined
    if (item === 'TIMESTEP') {
      step = Number(value)
      if (value.trim() === '' || !Number.isSafeInteger(step)) reader.fail(`expected an integer timestep, found ${quote(value)}`)
    } else if (item === 'NUMBER OF ATOMS') atoms = reader.count(value, 'an atom count')
    else if (item === 'TIME') time = reader.numbers(value, 1, 'a time')[0]!
    else units = value.trim()
  }
}

function readBox(reader: LineReader, flags: readonly string[], rows: readonly string[]): Cell {
  const general = flags[0] === 'abc', tilted = flags[0] === 'xy'
  const boundary = flags.slice(general ? 2 : tilted ? 3 : 0)
  // LAMMPS marks a periodic direction with `pp`. Versions before 2010 wrote no flags; periodic is their default.
  const isPeriodic = (axis: number): boolean => boundary[axis] === undefined || boundary[axis] === 'pp'
  const periodic = [isPeriodic(0), isPeriodic(1), isPeriodic(2)] as const
  const shape = general ? '"ax ay az originx"' : tilted ? '"lo hi tilt"' : '"lo hi"'
  const values = rows.flatMap(row => {
    const numbers = reader.numbers(row, general ? 4 : tilted ? 3 : 2, `three box lines of ${shape}`)
    return [numbers[0]!, numbers[1]!, numbers[2] ?? 0, numbers[3] ?? 0]
  }) as [number, number, number, number, number, number, number, number, number, number, number, number]
  if (general) {
    const [ax, ay, az, ox, bx, by, bz, oy, cx, cy, cz, oz] = values
    return { vectors: [ax, ay, az, bx, by, bz, cx, cy, cz], origin: [ox, oy, oz], periodic }
  }
  // The x and y bounds enclose the tilted cell: https://docs.lammps.org/Howto_triclinic.html
  const [xmin, xmax, xy, , ymin, ymax, xz, , zlo, zhi, yz] = values
  const xlo = xmin - Math.min(0, xy, xz, xy + xz), xhi = xmax - Math.max(0, xy, xz, xy + xz)
  const ylo = ymin - Math.min(0, yz), yhi = ymax - Math.max(0, yz)
  return { vectors: [xhi - xlo, 0, 0, xy, yhi - ylo, 0, xz, yz, zhi - zlo], origin: [xlo, ylo, zlo], periodic }
}

const POSITION_COLUMNS: readonly { readonly names: readonly string[]; readonly scaled: boolean }[] = [
  { names: ['x', 'y', 'z'], scaled: false },
  { names: ['xu', 'yu', 'zu'], scaled: false },
  { names: ['xs', 'ys', 'zs'], scaled: true },
  { names: ['xsu', 'ysu', 'zsu'], scaled: true },
]

const SKIP = 0, ID = 1, TYPE = 2, NAME = 3, X = 4

export function parseDumpFrame(span: TextSpan, elements?: readonly string[]): ParsedFrame {
  const header = readDumpHeader(span)
  if (header === undefined) throw new IncompleteError(span.source, 'the text ends inside a frame header', { byte: span.base + span.from })
  const { buf, to, base, source } = span, { atoms: count, columns, step } = header
  const layout = POSITION_COLUMNS.find(({ names }) => names.every(name => columns.includes(name)))
  if (layout === undefined) {
    throw new TrajectoryFormatError(source, `expected position columns "x y z", "xu yu zu", "xs ys zs" or "xsu ysu zsu", found "${columns.join(' ')}"`, { byte: base + header.body })
  }
  const nameColumn = columns.includes('element') ? 'element' : 'typelabel'
  const roles = Uint8Array.from(columns, name => name === 'id' ? ID : name === 'type' ? TYPE : name === nameColumn ? NAME
    : layout.names.includes(name) ? X + layout.names.indexOf(name) : SKIP)
  const used = roles.findLastIndex(role => role !== SKIP) + 1

  let positions = new Float32Array(count * 3), types = new Uint16Array(count), ids = columns.includes('id') ? new Uint32Array(count) : undefined
  const [ax, ay, az, bx, by, bz, cx, cy, cz] = header.cell.vectors, [ox, oy, oz] = header.cell.origin
  const table = new SpeciesTable(elements, columns.includes('type'), columns.includes(nameColumn))
  const badLine = (row: number, detail: string, at: number): never => {
    throw new TrajectoryFormatError(source, `step ${step}, atom line ${row + 1}: ${detail}`, { byte: base + at })
  }

  let at = header.body
  if (count > 0 && at < to) {
    const found = words(buf.toString('latin1', at, nextLine(buf, at))).length
    if (found !== columns.length) badLine(0, `expected ${columns.length} columns (${columns.join(' ')}), found ${found}`, at)
  }
  const coordinate = [0, 0, 0]
  for (let row = 0; row < count; row++) {
    if (at >= to) throw new IncompleteError(source, `step ${step}: expected ${count} atom lines, found ${row}`, { byte: base + at })
    let type = 0, name = 0, nameAt = 0
    for (let column = 0; column < used; column++) {
      const role = roles[column]!
      if (role >= X) {
        const value = readNumber(buf, at)
        // The difference is NaN for both NaN and infinity.
        if (value - value !== 0) badLine(row, `expected a number in column "${columns[column]}", found ${tokenAt(buf, cursor)}`, cursor)
        coordinate[role - X] = value
        at = cursor
      } else if (role === ID || role === TYPE) {
        const value = readInteger(buf, at)
        if (value < 0) badLine(row, `expected an integer up to 4294967295 in column "${columns[column]}", found ${tokenAt(buf, cursor)}`, cursor)
        if (role === ID) ids![row] = value
        else type = value
        at = cursor
      } else {
        while (buf[at]! <= 32 && buf[at] !== 10) at++
        if (buf[at] === 10) badLine(row, `the line ends before column "${columns[column]}"`, at)
        const tokenStart = at
        let c = buf[at]!, packed = 0
        while (c > 32) { packed = packed << 8 | c; c = buf[++at]! }
        if (role === NAME) {
          nameAt = tokenStart
          // Four bytes pack exactly; a longer name is looked up by its text every time.
          name = at - tokenStart <= 4 ? packed : -1
        }
      }
    }
    types[row] = table.find(type, name, buf, nameAt)
    const x = coordinate[0]!, y = coordinate[1]!, z = coordinate[2]!, i = row * 3
    positions[i] = layout.scaled ? ox + x * ax + y * bx + z * cx : x
    positions[i + 1] = layout.scaled ? oy + x * ay + y * by + z * cy : y
    positions[i + 2] = layout.scaled ? oz + x * az + y * bz + z * cz : z
    while (buf[at] !== 10) at++
    at++
  }
  for (; at < to; at++) {
    if (buf[at]! > 32) throw new TrajectoryFormatError(source, `step ${step}: found more than the ${count} atom lines that "NUMBER OF ATOMS" announces`, { byte: base + at })
  }

  const species = table.sorted(types)
  // `atom_modify id no` writes 0 for every atom, which identifies nothing.
  if (ids?.every(id => id === 0) === true) ids = undefined
  if (ids !== undefined) {
    const ordered = orderByIds(ids, positions, types)
    if ('duplicate' in ordered) throw new TrajectoryFormatError(source, `step ${step}: atom id ${ordered.duplicate} appears more than once`, { byte: base + header.body })
    ;({ positions, types } = ordered)
    ids = ordered.ids as typeof ids
  }
  return {
    step, positions, cell: header.cell, atoms: { species, types, ...(ids === undefined ? {} : { ids }) },
    ...(header.time === undefined ? {} : { scalars: { time: header.time } }), ...(header.units === undefined ? {} : { units: header.units }),
  }
}

/** Assigns species while rows stream by, in order of first appearance. */
class SpeciesTable {
  private readonly elements: readonly string[] | undefined
  private readonly typed: boolean
  private readonly named: boolean
  private readonly species: KeyedSpecies[] = []
  private readonly sourceTypes: number[] = []
  private readonly byKey = new Map<string, number>()
  private lastType = -1
  private lastName = -1
  private last = 0

  constructor(elements: readonly string[] | undefined, typed: boolean, named: boolean) {
    this.elements = elements
    this.typed = typed
    this.named = named
  }

  find(type: number, name: number, buf: Buffer, nameAt: number): number {
    if (type === this.lastType && name === this.lastName && name !== -1) return this.last
    this.lastType = type
    this.lastName = name
    return this.last = this.lookup(type, buf, nameAt)
  }

  private lookup(type: number, buf: Buffer, nameAt: number): number {
    let end = nameAt
    while (this.named && buf[end]! > 32) end++
    const name = buf.toString('latin1', nameAt, end), key = this.typed ? this.named ? `${type} ${name}` : String(type) : name
    const known = this.byKey.get(key)
    if (known !== undefined) return known
    const index = this.species.push(this.named ? namedSpecies(name, key) : this.typed ? numberedSpecies(type, this.elements) : { key, label: 'unknown' }) - 1
    if (index > 0xFFFF) throw new RangeError('A frame has more than 65536 species')
    this.sourceTypes.push(type)
    this.byKey.set(key, index)
    return index
  }

  /** Species in type order, with `types` rewritten to match. */
  sorted(types: Uint16Array): KeyedSpecies[] {
    const { species, sourceTypes } = this
    const order = species.map((_, i) => i).sort((a, b) => sourceTypes[a]! - sourceTypes[b]! || (species[a]!.key < species[b]!.key ? -1 : 1))
    if (order.some((from, i) => from !== i)) {
      const target = new Uint16Array(order.length)
      order.forEach((from, i) => { target[from] = i })
      for (let i = 0; i < types.length; i++) types[i] = target[types[i]!]!
    }
    return order.map(i => species[i]!)
  }
}
