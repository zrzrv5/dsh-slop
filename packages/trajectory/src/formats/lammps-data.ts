/** LAMMPS data files: https://docs.lammps.org/read_data.html */
import type { Cell } from '@dsh-slop/workbench-contract'
import { isElement } from '../elements.ts'
import { IncompleteError, TrajectoryFormatError } from '../errors.ts'
import { numberedSpecies, orderByIds, type AtomList, type KeyedSpecies, type ParsedFrame } from '../frame.ts'
import { cursor, LineReader, nextLine, quote, readInteger, readNumber, readWord, tokenAt, words, type TextSpan } from '../text.ts'

/** Position of the type and x columns for each atom style; the id is always first. */
interface AtomColumns { readonly type: number; readonly x: number }
const STYLES = new Map<string, AtomColumns>(Object.entries({
  atomic: { type: 1, x: 2 }, charge: { type: 1, x: 3 }, dipole: { type: 1, x: 3 }, hybrid: { type: 1, x: 2 },
  bond: { type: 2, x: 3 }, angle: { type: 2, x: 3 }, molecular: { type: 2, x: 3 }, full: { type: 2, x: 4 },
  sphere: { type: 1, x: 4 }, ellipsoid: { type: 1, x: 4 },
}))

export function parseDataFile(span: TextSpan, elements?: readonly string[]): ParsedFrame {
  const reader = new LineReader(span)
  const title = reader.require('a title line')
  const step = /\btimestep = (\d+)/u.exec(title)?.[1], units = /\bunits = (\w+)/u.exec(title)?.[1]
  const header = new Map<string, number[]>()
  /** Type names from `Atom Type Labels`, or from the comments that `Masses` lines often carry. */
  const labels = new Map<string, number>(), names = new Map<number, string>()
  let section = '', rows: AtomRows | undefined
  for (let line = reader.next(); line !== undefined; line = reader.next()) {
    const [text = '', comment = ''] = line.split('#', 2), tokens = words(text)
    if (tokens.length === 0) continue
    if (tokens.every(token => /^[A-Za-z]/u.test(token))) {
      section = tokens.join(' ')
      if (section !== 'Atoms') continue
      const count = header.get('atoms')?.[0]
      if (count === undefined) return reader.fail('the "Atoms" section comes before the "N atoms" line')
      rows = readAtoms(reader, count, words(comment)[0], labels)
    } else if (section === '') {
      const keyword = tokens.filter(token => Number.isNaN(Number(token))).join(' ')
      header.set(keyword, keyword === 'atoms' ? [reader.count(tokens[0]!, 'an atom count')] : tokens.map(Number).filter(value => !Number.isNaN(value)))
    } else if (section === 'Masses') {
      const name = words(comment)[0]
      const type = labels.get(tokens[0]!) ?? Number(tokens[0])
      if (name !== undefined && isElement(name)) names.set(type, name)
    } else if (section === 'Atom Type Labels' && tokens[1] !== undefined) labels.set(tokens[1], Number(tokens[0]))
  }
  if (rows === undefined) throw new IncompleteError(span.source, 'expected an "Atoms" section', { byte: span.base + span.to })

  for (const [name, type] of labels) names.set(type, name)
  const { positions, ...atoms } = finishAtoms(rows, names, elements, span.source)
  return { positions, atoms, cell: readCell(header, reader), ...(step === undefined ? {} : { step: Number(step) }), ...(units === undefined ? {} : { units }) }
}

interface AtomRows { readonly ids: Uint32Array; readonly types: Uint32Array; readonly positions: Float32Array<ArrayBuffer> }

function readAtoms(reader: LineReader, count: number, style: string | undefined, labels: ReadonlyMap<string, number>): AtomRows {
  const { buf, to, base, source } = reader.span
  const rows = { ids: new Uint32Array(count), types: new Uint32Array(count), positions: new Float32Array(count * 3) }
  if (count === 0) return rows
  let first: string[]
  do first = words(reader.require(`${count} lines in the "Atoms" section`).replace(/#.*$/u, ''))
  while (first.length === 0)
  const columns = atomColumns(reader, style, first)
  let at = reader.lineStart
  for (let row = 0; row < count; row++) {
    if (at >= to) throw new IncompleteError(source, `expected ${count} lines in the "Atoms" section, found ${row}`, { byte: base + at })
    const bad = (what: string): never => {
      throw new TrajectoryFormatError(source, `line ${row + 1} of the "Atoms" section: expected ${what}, found ${tokenAt(buf, cursor)}`, { byte: base + cursor })
    }
    const id = readInteger(buf, at)
    if (id < 0) bad('an atom id')
    rows.ids[row] = id
    for (let column = 1; column < columns.type; column++) readWord(buf, cursor)
    const typeAt = cursor
    let type = readInteger(buf, typeAt)
    if (type < 0) {
      type = labels.get(readWord(buf, typeAt)) ?? -1
      if (type < 0) { readInteger(buf, typeAt); bad('an atom type') }
    }
    rows.types[row] = type
    for (let column = columns.type + 1; column < columns.x; column++) readWord(buf, cursor)
    for (let axis = 0; axis < 3; axis++) {
      const value = readNumber(buf, cursor)
      if (value - value !== 0) bad('a coordinate')
      rows.positions[row * 3 + axis] = value
    }
    at = nextLine(buf, cursor)
  }
  reader.at = at
  return rows
}

function atomColumns(reader: LineReader, style: string | undefined, tokens: readonly string[]): AtomColumns {
  if (style !== undefined) {
    const known = STYLES.get(style)
    if (known === undefined) return reader.fail(`atom style ${quote(style)} is not supported, expected one of ${[...STYLES.keys()].join(', ')}`)
    if (tokens.length < known.x + 3) reader.fail(`expected at least ${known.x + 3} columns for atom style ${style}, found ${tokens.length}`)
    return known
  }
  // Without "# style" the columns must speak for themselves; image flags are three trailing integers.
  const integer = tokens.map(token => /^[+-]?\d+$/u.test(token))
  const columns = tokens.length - (tokens.length > 7 && integer.slice(-3).every(Boolean) ? 3 : 0)
  if (columns === 5) return STYLES.get('atomic')!
  // A charge is written with a decimal point; a molecular type is an integer.
  if (columns === 6 && !integer[2]) return STYLES.get('charge')!
  if (columns === 7 && integer[1] && integer[2] && !integer[3]) return STYLES.get('full')!
  return reader.fail(`cannot tell the atom style from ${tokens.length} columns; write it after the section title, for example "Atoms # charge"`)
}

function finishAtoms({ ids, types: sourceTypes, positions }: AtomRows, names: ReadonlyMap<number, string>, elements: readonly string[] | undefined, source: string): AtomList & Pick<ParsedFrame, 'positions'> {
  const present = [...new Set(sourceTypes)].sort((a, b) => a - b)
  if (present.length > 0xFFFF) throw new TrajectoryFormatError(source, 'more than 65535 atom types')
  const species = present.map((type): KeyedSpecies => {
    const name = names.get(type)
    if (name === undefined) return numberedSpecies(type, elements)
    return isElement(name) ? { key: String(type), label: name, element: name } : { key: String(type), label: name }
  })
  const index = new Map(present.map((type, i) => [type, i]))
  const ordered = orderByIds(ids, positions, Uint16Array.from(sourceTypes, type => index.get(type)!))
  if ('duplicate' in ordered) throw new TrajectoryFormatError(source, `atom id ${ordered.duplicate} appears more than once in the "Atoms" section`)
  return { species, ...ordered }
}

/** Data files hold the true lower and upper bounds, not a bounding box, and never say which directions are periodic. */
function readCell(header: ReadonlyMap<string, readonly number[]>, reader: LineReader): Cell {
  const periodic = [true, true, true] as const
  const values = (keyword: string, length: number, fallback: readonly number[]): readonly number[] => {
    const found = header.get(keyword) ?? fallback
    if (found.length !== length || !found.every(Number.isFinite)) reader.fail(`expected ${length} numbers before "${keyword}"`)
    return found
  }
  if (header.has('avec')) {
    const vectors = [...values('avec', 3, []), ...values('bvec', 3, []), ...values('cvec', 3, [])]
    return { vectors: vectors as unknown as Cell['vectors'], origin: values('abc origin', 3, [0, 0, 0]) as unknown as Cell['origin'], periodic }
  }
  // LAMMPS's own defaults for bounds that are left out.
  const [xlo, xhi] = values('xlo xhi', 2, [-0.5, 0.5]) as [number, number]
  const [ylo, yhi] = values('ylo yhi', 2, [-0.5, 0.5]) as [number, number]
  const [zlo, zhi] = values('zlo zhi', 2, [-0.5, 0.5]) as [number, number]
  const [xy, xz, yz] = values('xy xz yz', 3, [0, 0, 0]) as [number, number, number]
  return { vectors: [xhi - xlo, 0, 0, xy, yhi - ylo, 0, xz, yz, zhi - zlo], origin: [xlo, ylo, zlo], periodic }
}
