/** Finds frame boundaries while text streams through a window. One scanner per source. */
import type { Cell } from '@dsh-slop/workbench-contract'
import { IncompleteError, TrajectoryFormatError } from './errors.ts'
import { allNumbers, boxCell, deepmdAtoms, type DeepmdParts } from './formats/deepmd.ts'
import { readDumpHeader, type DumpHeader } from './formats/lammps-dump.ts'
import { groupedAtoms, readVaspHeader } from './formats/vasp.ts'
import { shareAtoms, type AtomList } from './frame.ts'
import type { FrameRange, StreamFormat } from './protocol.ts'
import { countNewlines, LineReader, quote, skipLines, words, type TextSpan } from './text.ts'
import type { TextWindow } from './text-window.ts'

export interface ScanHost {
  readonly source: string
  readonly window: TextWindow
  readonly elements: readonly string[] | undefined
  /** The frame's text is still in the window during this call if nothing was emitted before. */
  emit(frame: FrameRange): void
  /** Register an atom list and return the index that `FrameRange.facts` uses. */
  atoms(list: AtomList): number
}

export interface Scanner {
  /** Look at newly appended text and update `window.keep`. */
  scan(): void
  /** The source has ended. Returns true when it stopped inside a frame. */
  finish(ending: Ending): boolean
}

/**
 * How far the end of a source can be trusted. `intact`: a gzip checksum matched, so a missing final newline does not
 * mean a cut line. `cut`: the compressed data stops early. `unknown`: plain text, which looks the same either way.
 */
export type Ending = 'intact' | 'cut' | 'unknown'

/** A header longer than this is not a header. */
const MAX_HEADER = 4 << 20

abstract class BaseScanner {
  protected readonly host: ScanHost
  protected emitted = 0
  constructor(host: ScanHost) { this.host = host }

  protected emit(frame: FrameRange): void { this.emitted++; this.host.emit(frame) }

  /** Text from uncompressed offset `from` to the end of the window. */
  protected span(from: number): TextSpan {
    const { window, source } = this.host
    return { source, buf: window.buf, from: from - window.base, to: window.end, base: window.base }
  }

  /** Whether anything but blanks follows `from`. */
  protected hasText(from: number): boolean {
    const { buf, from: at, to } = this.span(from)
    for (let i = at; i < to; i++) if (buf[i]! > 32) return true
    return false
  }

  protected endsWithNewline(): boolean {
    const { window } = this.host
    return window.end > 0 && window.buf[window.end - 1] === 10
  }

  protected checkHeader(from: number, what: string): void {
    if (this.host.window.position - from > MAX_HEADER) throw new TrajectoryFormatError(this.host.source, `expected ${what} within ${MAX_HEADER} bytes`, { byte: from })
  }
}

/** Frames start at `ITEM:` lines. Searching for the next one also recovers after a run that was killed and appended to. */
class DumpScanner extends BaseScanner implements Scanner {
  private start = 0
  private at = 0
  private lines = 0
  private header: DumpHeader | undefined

  scan(): void {
    const { window } = this.host
    for (;;) {
      if (this.header === undefined) {
        this.header = readDumpHeader(this.span(this.start))
        if (this.header === undefined) {
          this.checkHeader(this.start, 'the end of a frame header')
          window.keep = this.start
          return
        }
        this.at = window.base + this.header.body
        this.lines = 0
      }
      const { buf, base, end } = window, from = this.at - base
      const next = buf.subarray(0, end).indexOf('ITEM: ', from)
      // The last bytes may be a newline and the beginning of the next "ITEM: ".
      const to = next < 0 ? Math.max(from, end - 6) : next
      this.lines += countNewlines(buf, from, to)
      this.at = base + to
      if (next < 0) {
        window.keep = this.emitted === 0 ? this.start : this.at
        return
      }
      this.emit({ start: this.start, end: this.at, step: this.header.step })
      this.start = this.at
      this.header = undefined
    }
  }

  finish(ending: Ending): boolean {
    if (this.header === undefined) return this.hasText(this.start)
    const { window } = this.host
    const lines = this.lines + countNewlines(window.buf, this.at - window.base, window.end)
    const tail = window.buf.subarray(0, window.end).lastIndexOf(10) + 1, rest = window.buf.toString('latin1', tail, window.end)
    if (lines >= this.header.atoms && rest !== '' && 'ITEM: '.startsWith(rest)) {
      this.emit({ start: this.start, end: window.base + tail, step: this.header.step })
      return true
    }
    const unended = ending === 'intact' && !this.endsWithNewline() ? 1 : 0
    if (lines + unended < this.header.atoms) return true
    this.emit({ start: this.start, end: window.position, step: this.header.step })
    return false
  }
}

/** Formats with one structure per file: the frame is the whole text. */
class WholeScanner extends BaseScanner implements Scanner {
  scan(): void { this.host.window.keep = 0 }
  finish(ending: Ending): boolean {
    const { buf, end } = this.host.window
    // These files are often edited by hand, so a missing final newline is accepted unless the file is known to be cut.
    this.emit({ start: 0, end: ending === 'cut' ? buf.subarray(0, end).lastIndexOf(10) + 1 : end })
    return ending === 'cut'
  }
}

class XdatcarScanner extends BaseScanner implements Scanner {
  private start = 0
  /** Set while atom lines are being skipped. */
  private frame: { readonly facts: NonNullable<FrameRange['facts']>; readonly start: number; at: number; left: number } | undefined
  private header: { readonly atoms: number; readonly count: number; readonly cell: Cell } | undefined

  scan(): void {
    const { window } = this.host
    for (;;) {
      if (this.frame === undefined && !this.readFrameStart()) {
        this.checkHeader(this.start, '"Direct configuration="')
        window.keep = this.start
        return
      }
      const frame = this.frame!, { at, left } = skipLines(window.buf, frame.at - window.base, window.end, frame.left)
      frame.at = window.base + at
      frame.left = left
      if (left > 0) {
        window.keep = this.emitted === 0 ? frame.start : frame.at
        return
      }
      this.close(frame.at)
    }
  }

  private close(end: number): void {
    const { facts, start } = this.frame!
    this.emit({ start, end, facts, ...(facts.step === undefined ? {} : { step: facts.step }) })
    this.start = end
    this.frame = undefined
  }

  /** Read "Direct configuration=", with the header before it when there is one. False while text is missing. */
  private readFrameStart(): boolean {
    const reader = new LineReader(this.span(this.start))
    let marker = reader.next()
    while (marker !== undefined && marker.trim() === '' && this.header !== undefined) marker = reader.next()
    if (marker === undefined) return false
    if (!CONFIGURATION.test(marker) || this.header === undefined) {
      const headerReader = new LineReader(this.span(this.host.window.base + reader.lineStart))
      try {
        const header = readVaspHeader(headerReader), list = groupedAtoms(header.counts, header.symbols, this.host.elements)
        marker = headerReader.next()
        while (marker !== undefined && marker.trim() === '') marker = headerReader.next()
        if (marker === undefined) return false
        if (!CONFIGURATION.test(marker)) headerReader.fail(`expected "Direct configuration=", found ${quote(marker)}`)
        this.header = { atoms: this.host.atoms(shareAtoms(list)), count: list.types.length, cell: header.cell }
      } catch (error) {
        if (error instanceof IncompleteError) return false
        throw error
      }
      reader.at = headerReader.at
    }
    const { atoms, cell, count } = this.header, step = /=\s*(\d+)/u.exec(marker)?.[1], start = this.host.window.base + reader.at
    this.frame = { facts: { atoms, cell, fractional: /^\s*d/iu.test(marker), ...(step === undefined ? {} : { step: Number(step) }) }, start, at: start, left: count }
    return true
  }

  finish(ending: Ending): boolean {
    if (this.frame === undefined) return this.hasText(this.start)
    if (ending === 'intact' && this.frame.left === 1 && !this.endsWithNewline()) { this.close(this.host.window.position); return false }
    return true
  }
}
const CONFIGURATION = /^\s*(?:direct|cartesian)\s+configuration/iu

/** Each ionic step prints its lattice, a "POSITION  TOTAL-FORCE" table and then its energy, among much other text. */
class OutcarScanner extends BaseScanner implements Scanner {
  private at = 0
  private atoms: { readonly list: number; readonly count: number } | undefined
  private cell: Cell | undefined
  private step: number | undefined
  /** An electronic step has started since the last frame. */
  private started = false
  /** The position table of a step whose energy has not been seen yet. `end` is set once all its lines are. */
  private table: { start: number; end?: number } | undefined

  scan(): void {
    const { window } = this.host
    while (this.advance()) { /* one marker at a time */ }
    window.keep = this.atoms === undefined ? 0 : this.table !== undefined && this.emitted === 0 ? this.table.start : this.at
  }

  private advance(): boolean {
    const { window } = this.host, text = window.buf.subarray(0, window.end), from = this.at - window.base
    if (this.atoms === undefined) return this.readHeader(text, from)
    if (this.table !== undefined && this.table.end === undefined) {
      const { at, left } = skipLines(window.buf, this.table.start - window.base, window.end, this.atoms.count)
      if (left > 0) { this.at = this.table.start; return false }
      this.table.end = this.at = window.base + at
      return true
    }
    const markers = this.table === undefined ? ['Iteration', 'direct lattice vectors', 'TOTAL-FORCE (eV'] : ['TOTEN']
    let next = -1, marker = ''
    for (const candidate of markers) {
      const found = next < 0 ? text.indexOf(candidate, from) : text.subarray(0, next).indexOf(candidate, from)
      if (found >= 0) { next = found; marker = candidate }
    }
    if (next < 0) {
      // Keep the unfinished last line: it may hold the beginning of a marker.
      this.at = window.base + Math.max(from, text.lastIndexOf(10) + 1)
      return false
    }
    const lineStart = Math.max(from, text.lastIndexOf(10, next) + 1)
    const reader = new LineReader(this.span(window.base + lineStart)), line = reader.next()
    if (line === undefined) { this.at = window.base + lineStart; return false }
    if (marker === 'Iteration') {
      const step = /Iteration\s+(\d+)\s*\(/u.exec(line)?.[1]
      if (step !== undefined) { this.step = Number(step); this.started = true }
    } else if (marker === 'direct lattice vectors') {
      const rows: string[] = []
      while (rows.length < 3) {
        const row = reader.next()
        if (row === undefined) { this.at = window.base + lineStart; return false }
        rows.push(row)
      }
      this.cell = { vectors: rows.flatMap(row => latticeRow(reader, row)) as unknown as Cell['vectors'], origin: [0, 0, 0], periodic: [true, true, true] }
    } else if (marker === 'TOTAL-FORCE (eV') {
      if (reader.next() === undefined) { this.at = window.base + lineStart; return false }
      if (this.cell === undefined) reader.fail('expected "direct lattice vectors" before the first position table')
      this.table = { start: window.base + reader.at }
    } else {
      const energy = /free\s+energy\s+(?:ML\s+)?TOTEN\s*=\s*(\S+)/u.exec(line)?.[1]
      if (energy !== undefined) this.close(reader, Number(energy))
    }
    this.at = window.base + reader.at
    return true
  }

  private close(reader: LineReader, energy: number): void {
    if (!Number.isFinite(energy)) reader.fail('expected an energy after "TOTEN ="')
    const { start, end } = this.table!, { step } = this
    this.emit({
      start, end: end!, ...(step === undefined ? {} : { step }),
      facts: { atoms: this.atoms!.list, cell: this.cell!, scalars: { energy }, ...(step === undefined ? {} : { step }) },
    })
    this.table = undefined
    this.step = undefined
    this.started = false
  }

  private readHeader(text: Buffer, from: number): boolean {
    const found = text.indexOf('ions per type', from)
    const line = found < 0 ? -1 : text.indexOf(10, found)
    if (line < 0) {
      if (text.length > 64 << 20) throw new TrajectoryFormatError(this.host.source, 'expected "ions per type" near the start of the file', { byte: 0 })
      this.at = this.host.window.base + Math.max(0, found < 0 ? text.lastIndexOf(10) + 1 : found)
      return false
    }
    const head = text.toString('latin1', 0, line)
    const counts = words(/ions per type\s*=\s*([\d\s]*)$/u.exec(head)?.[1] ?? '').map(Number)
    const symbols = [...head.matchAll(/VRHFIN\s*=\s*([A-Za-z]{1,2})\s*:/gu)].map(match => match[1]!)
    const titles = symbols.length > 0 ? symbols : [...head.matchAll(/TITEL\s*=\s*\S+\s+([A-Za-z]{1,2})(?:_\S*)?\s/gu)].map(match => match[1]!)
    if (counts.length === 0 || titles.length !== counts.length) {
      throw new TrajectoryFormatError(this.host.source, `expected one element (VRHFIN or TITEL) for each count in "ions per type", found ${titles.length} elements and ${counts.length} counts`, { byte: found })
    }
    const list = groupedAtoms(counts, titles, undefined)
    this.atoms = { list: this.host.atoms(shareAtoms(list)), count: list.types.length }
    // The initial lattice is printed both before and after this line; the search below starts over to find it.
    this.at = this.host.window.base
    return true
  }

  finish(): boolean {
    if (this.atoms === undefined) throw new IncompleteError(this.host.source, 'the file ends before "ions per type"')
    return this.table !== undefined || this.started
  }
}

/** Fortran prints fixed-width columns that can touch: `-10.000000000-10.000000000`. */
function latticeRow(reader: LineReader, row: string): number[] {
  return reader.numbers(row.replace(/(\d)-/gu, '$1 -'), 3, 'a lattice vector of three numbers')
}

/** DeePMD raw: one frame per line of `coord.raw`, with the other files alongside. */
class DeepmdRawScanner extends BaseScanner implements Scanner {
  private at = 0
  private readonly list: number
  private readonly box: Float64Array | undefined
  private readonly energy: Float64Array | undefined
  private readonly names: DeepmdParts['names']

  constructor(host: ScanHost, parts: DeepmdParts) {
    super(host)
    this.list = host.atoms(shareAtoms(deepmdAtoms(parts, host.elements)))
    this.names = parts.names
    this.box = parts.box === undefined ? undefined : allNumbers(parts.names.box, parts.box)
    this.energy = parts.energy === undefined ? undefined : allNumbers(parts.names.energy, parts.energy)
    if (this.box !== undefined && this.box.length % 9 !== 0) throw new TrajectoryFormatError(parts.names.box, `expected 9 numbers per frame, found ${this.box.length} in total`)
  }

  scan(): void {
    const { window } = this.host
    for (;;) {
      const { buf, base, end } = window, from = this.at - base, next = buf.indexOf(10, from)
      if (next < 0 || next >= end) break
      this.close(base + next + 1)
    }
    window.keep = this.at
  }

  private close(end: number): void {
    const index = this.emitted, start = this.at
    this.at = end
    if (isBlank(this.span(start), end - start)) return
    let cell: Cell | undefined
    if (this.box !== undefined) {
      if (this.box.length < index * 9 + 9) throw new TrajectoryFormatError(this.names.box, `expected a box for frame ${index + 1} of ${this.host.source}, found ${this.box.length / 9} boxes`)
      cell = boxCell(this.box.subarray(index * 9, index * 9 + 9))
    }
    if (this.energy !== undefined && this.energy.length <= index) throw new TrajectoryFormatError(this.names.energy, `expected an energy for frame ${index + 1} of ${this.host.source}, found ${this.energy.length}`)
    this.emit({ start, end, facts: { atoms: this.list, ...(cell === undefined ? {} : { cell }), ...(this.energy === undefined ? {} : { scalars: { energy: this.energy[index]! } }) } })
  }

  finish(ending: Ending): boolean {
    if (!this.hasText(this.at)) return false
    if (ending !== 'intact') return true
    this.close(this.host.window.position)
    return false
  }
}

const isBlank = ({ buf, from }: TextSpan, length: number): boolean => {
  for (let i = from; i < from + length; i++) if (buf[i]! > 32) return false
  return true
}

export function createScanner(format: StreamFormat, host: ScanHost, deepmd: DeepmdParts | undefined): Scanner {
  switch (format) {
    case 'lammps-dump': return new DumpScanner(host)
    case 'vasp-xdatcar': return new XdatcarScanner(host)
    case 'vasp-outcar': return new OutcarScanner(host)
    case 'lammps-data': case 'vasp-poscar': return new WholeScanner(host)
    case 'deepmd-raw':
      if (deepmd === undefined) throw new TrajectoryFormatError(host.source, 'deepmd/raw needs type.raw next to coord.raw')
      return new DeepmdRawScanner(host, deepmd)
  }
}
