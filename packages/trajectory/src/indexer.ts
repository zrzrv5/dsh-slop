/** Reads sources once, in order, and reports where their frames and gzip checkpoints are. Runs in a worker. */
import { parseText } from './decode.ts'
import { detectFormat, DETECT_BYTES } from './detect.ts'
import { TrajectoryFormatError } from './errors.ts'
import { shareAtoms, type AtomList } from './frame.ts'
import { GzipError, GzipReader, type Checkpoint } from './inflate.ts'
import type { FrameRange, IndexReply, IndexRequest, StreamFormat } from './protocol.ts'
import { createScanner, type Ending, type Scanner } from './scan.ts'
import { TextWindow } from './text-window.ts'

/** Uncompressed bytes between checkpoints at first; doubled whenever the limit on their number is reached. */
const CHECKPOINT_SPACING = 2 << 20
/** Text inflated before it is scanned, so that both stay in the CPU cache. */
const STEP = 1 << 20

type OpenRequest = Extract<IndexRequest, { kind: 'open' }>
type SourceRequest = Extract<IndexRequest, { kind: 'source' }>

export class Indexer {
  private readonly options: OpenRequest
  private readonly reply: (reply: IndexReply) => void
  private format: StreamFormat | undefined
  private first = true
  private source: SourceIndexer | undefined

  constructor(options: OpenRequest, reply: (reply: IndexReply) => void) {
    this.options = options
    this.reply = reply
    this.format = options.format
  }

  start(request: SourceRequest): void {
    this.source = new SourceIndexer(request, {
      options: this.options,
      decideFormat: (found, gzip) => {
        if (this.format !== undefined && this.format !== found) throw new TrajectoryFormatError(request.name, `expected the same format as the sources before it (${this.format}), found ${found}`)
        this.format = found
        this.reply({ kind: 'format', format: found, gzip })
      },
      presetFormat: this.options.format,
      onFirst: this.first ? frame => { this.first = false; this.reply(frame) } : undefined,
    })
  }

  bytes(bytes: Uint8Array, last: boolean): void {
    try {
      this.reply(this.source!.push(bytes, last))
    } catch (error) {
      this.reply(this.source!.batch())
      throw error
    }
  }
}

interface SourceContext {
  readonly options: OpenRequest
  readonly presetFormat: StreamFormat | undefined
  decideFormat(format: StreamFormat, gzip: boolean): void
  readonly onFirst: ((reply: Extract<IndexReply, { kind: 'first' }>) => void) | undefined
}

type Batch = Extract<IndexReply, { kind: 'batch' }>

class SourceIndexer {
  private readonly request: SourceRequest
  private readonly context: SourceContext
  private readonly window = new TextWindow(4 << 20)
  /** Undefined until the first two bytes are known, then whether the source is gzip. */
  private gzip: GzipReader | false | undefined
  private pending: Uint8Array = new Uint8Array(0)
  private scanner: Scanner | undefined
  private format: StreamFormat | undefined
  private atomLists: AtomList[] = []
  private emitted = 0
  private spacing = CHECKPOINT_SPACING
  private lastCheckpoint = -Infinity
  private checkpointCount = 0
  private frames: FrameRange[] = []
  private newAtoms: AtomList[] = []
  private checkpoints: (Checkpoint | 'thin')[] = []

  constructor(request: SourceRequest, context: SourceContext) { this.request = request; this.context = context }

  push(bytes: Uint8Array, last: boolean): Batch {
    let ending: Ending = 'unknown'
    if (this.gzip === undefined) {
      if (this.pending.length > 0) bytes = Buffer.concat([this.pending, bytes])
      if (bytes.length < 2 && !last) { this.pending = bytes; return this.batch() }
      this.gzip = bytes[0] === 0x1F && bytes[1] === 0x8B && this.startGzip()
    }
    if (this.gzip === false) {
      this.window.append(bytes)
      this.scan(last)
    } else {
      this.gzip.push(bytes, last)
      try {
        while (this.gzip.run(STEP)) this.scan(false)
      } catch (error) {
        if (!(error instanceof GzipError)) throw error
        // Frames before the damage are still good.
        this.scan(false)
        throw new TrajectoryFormatError(this.request.name, error.message, { compressedByte: error.offset })
      }
      this.scan(last)
      ending = this.gzip.mode === 'end' ? 'intact' : 'cut'
    }
    if (!last) return this.batch()
    if (this.scanner === undefined) return { ...this.batch(), end: { cut: true } }
    const cut = this.scanner.finish(ending)
    return { ...this.batch(), end: { cut: cut || ending === 'cut' } }
  }

  private startGzip(): GzipReader {
    const reader = new GzipReader(this.window)
    const limit = this.context.options.checkpoints
    reader.onBlock = () => {
      const { position } = this.window
      if (position - this.lastCheckpoint < this.spacing) return
      if (this.checkpointCount >= limit) {
        this.checkpoints.push('thin')
        this.checkpointCount = Math.ceil(this.checkpointCount / 2)
        this.spacing *= 2
        if (position - this.lastCheckpoint < this.spacing) return
      }
      this.checkpoints.push(reader.checkpoint())
      this.checkpointCount++
      this.lastCheckpoint = position
    }
    return reader
  }

  private scan(last: boolean): void {
    if (this.scanner === undefined && !this.recognise(last)) return
    this.scanner!.scan()
  }

  private recognise(last: boolean): boolean {
    const { window, request, context } = this
    // Nothing at all, for example a run that was killed before its first write.
    if (window.end === 0) return false
    const format = request.deepmd === undefined
      ? context.presetFormat ?? detectFormat(request.name, window.buf.subarray(0, Math.min(window.end, DETECT_BYTES)), last)
      : 'deepmd-raw'
    if (format === undefined) return false
    context.decideFormat(format, this.gzip !== false)
    this.format = format
    this.scanner = createScanner(format, {
      source: request.name, window, elements: context.options.elements,
      emit: frame => { this.emit(frame) },
      atoms: list => { this.newAtoms.push(list); return this.atomLists.push(list) - 1 },
    }, request.deepmd)
    return true
  }

  private emit(frame: FrameRange): void {
    if (this.emitted++ === 0) this.context.onFirst?.(this.parseFirst(frame))
    this.frames.push(frame)
  }

  private parseFirst({ start, end, facts }: FrameRange): Extract<IndexReply, { kind: 'first' }> {
    const { elements } = this.context.options, { format } = this
    const { atoms, ...frame } = parseText(this.request.name, facts !== undefined
      ? { kind: format === 'deepmd-raw' ? 'line' : 'rows', facts: { ...facts, atoms: this.atomLists[facts.atoms]! } }
      : { kind: format as 'lammps-dump' | 'lammps-data' | 'vasp-poscar', ...(elements === undefined ? {} : { elements }) }, this.window, start, end)
    return { kind: 'first', frame, atoms: shareAtoms(atoms) }
  }

  /** What was found since the last batch. */
  batch(): Batch {
    const { frames, newAtoms: atoms, checkpoints } = this
    this.frames = []
    this.newAtoms = []
    this.checkpoints = []
    return { kind: 'batch', frames, atoms, checkpoints, consumed: this.gzip instanceof GzipReader ? this.gzip.consumed : this.window.position }
  }
}
