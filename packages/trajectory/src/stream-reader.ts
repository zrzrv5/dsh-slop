/** Formats that are read front to back once: every text format, compressed or not. */
import type { Worker } from 'node:worker_threads'
import type { ByteSource, Frame, TrajectoryHeader, TrajectoryNoticeCode } from '@dsh-slop/workbench-contract'
import { TrajectoryFormatError, unpackError } from './errors.ts'
import type { DeepmdParts } from './formats/deepmd.ts'
import { publicTopology, type AtomList } from './frame.ts'
import type { Checkpoint } from './inflate.ts'
import { startWorker } from './pool.ts'
import type { Codec, FrameRange, IndexReply, IndexRequest, StreamFormat } from './protocol.ts'
import { BaseReader, type Resources } from './reader.ts'
import { SourceCache } from './source-cache.ts'

/** Source bytes sent to the index worker and not yet scanned. Further reading waits, which slows a remote transfer down. */
const IN_FLIGHT = 8 << 20

export interface StreamOptions {
  readonly format?: StreamFormat
  readonly elements?: readonly string[]
  readonly deepmd?: DeepmdParts
}

interface Part {
  readonly source: ByteSource
  readonly cache: SourceCache
  readonly checkpoints: Checkpoint[]
  readonly atoms: AtomList[]
  gzip: boolean
  consumed: number
  kept: number
  lastStep?: number
}

export class StreamReader extends BaseReader {
  private readonly options: StreamOptions
  private readonly parts: Part[]
  private readonly frames: { readonly part: Part; readonly range: FrameRange }[] = []
  private readonly worker: Worker
  private format: StreamFormat | undefined
  private base: AtomList | undefined
  /** Steps of finished sources, to recognise frames that a restart wrote again, and those of the current one. */
  private readonly steps = new Set<number>()
  private currentSteps: number[] = []
  private receiving = 0
  /** Lengths of the byte messages the worker has not answered yet. */
  private readonly unanswered: number[] = []
  private resume: (() => void) | undefined
  private head: TrajectoryHeader | undefined
  private settleOpen: ((error?: Error) => void) | undefined

  static async open(sources: readonly ByteSource[], options: StreamOptions, resources: Resources, signal: AbortSignal | undefined): Promise<StreamReader> {
    const reader = new StreamReader(sources, options, resources)
    const abort = (): void => { reader.fail(signal!.reason as Error) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        reader.settleOpen = error => { if (error === undefined) resolve(); else reject(error) }
        void reader.pump()
      })
      return reader
    } catch (error) {
      await reader.close()
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  private constructor(sources: readonly ByteSource[], options: StreamOptions, resources: Resources) {
    super(resources)
    this.options = options
    this.parts = sources.map((source, i) => ({
      source, cache: new SourceCache(source, resources.blocks, `${this.id}/${i}/`), checkpoints: [], atoms: [], gzip: false, consumed: 0, kept: 0,
    }))
    this.bytesTotal = sources.reduce((sum, { size }) => sum + size, 0)
    this.worker = startWorker()
    this.worker.on('message', (reply: IndexReply) => {
      try {
        this.receive(reply)
      } catch (error) {
        this.fail(error as Error)
      }
    })
    this.worker.on('error', error => { this.fail(error as Error) })
    this.worker.on('exit', code => { if (!this.complete) this.fail(new Error(`The trajectory worker stopped with code ${code}`)) })
    const { format, elements } = options
    this.send({ kind: 'open', checkpoints: Math.max(64, Math.floor(resources.checkpoints / sources.length)), ...(format === undefined ? {} : { format }), ...(elements === undefined ? {} : { elements }) })
  }

  get header(): TrajectoryHeader { return this.head! }

  private send(request: IndexRequest): void { this.worker.postMessage(request) }

  private async pump(): Promise<void> {
    const { signal } = this.closed, { deepmd } = this.options
    try {
      for (const { source, cache } of this.parts) {
        this.send({ kind: 'source', name: source.name, size: source.size, ...(deepmd === undefined ? {} : { deepmd }) })
        let sent = 0
        if (source.size > 0) {
          for await (const chunk of source.stream({ signal })) {
            for (const bytes of cache.write(chunk)) await this.sendBytes(bytes, false)
            sent += chunk.length
            if (this.failure !== undefined || signal.aborted) return
          }
        }
        if (sent !== source.size) throw new RangeError(`${source.name} ended after ${sent} of the ${source.size} bytes it had when opened`)
        await this.sendBytes(new Uint8Array(0), true)
      }
    } catch (error) {
      this.fail(error as Error)
    }
  }

  private async sendBytes(bytes: Uint8Array, last: boolean): Promise<void> {
    this.unanswered.push(bytes.length)
    this.send({ kind: 'bytes', bytes, last })
    if (this.unanswered.reduce((sum, length) => sum + length, 0) < IN_FLIGHT) return
    await new Promise<void>(resolve => { this.resume = resolve })
  }

  private receive(reply: IndexReply): void {
    if (this.failure !== undefined || this.closed.signal.aborted) return
    const part = this.parts[this.receiving]!
    switch (reply.kind) {
      case 'format':
        this.format = reply.format
        part.gzip = reply.gzip
        return
      case 'first': {
        const { units, ...frame } = reply.frame
        this.base = reply.atoms
        this.head = {
          format: this.format!, sources: this.parts.map(({ source }) => source.name), topology: publicTopology(reply.atoms), lengthUnit: this.lengthUnit(units, part),
        }
        if (reply.atoms.species.some(({ element }) => element === undefined)) this.notice('assumed-elements', part)
        this.keep({ index: 0, ...frame })
        return
      }
      case 'batch': this.receiveBatch(reply, part); return
      case 'failed': this.fail(unpackError(reply.error))
    }
  }

  private receiveBatch(batch: Extract<IndexReply, { kind: 'batch' }>, part: Part): void {
    this.bytesRead += this.unanswered.shift() ?? 0
    part.consumed = batch.consumed
    part.atoms.push(...batch.atoms)
    for (const entry of batch.checkpoints) {
      if (entry === 'thin') part.checkpoints.splice(0, Infinity, ...part.checkpoints.filter((_, i) => i % 2 === 0))
      else part.checkpoints.push(entry)
    }
    for (const range of batch.frames) this.addFrame(part, range)
    if (batch.end !== undefined) this.endPart(part, batch.end.cut)
    if (this.indexed > 0) this.settleOpen?.()
    if (this.failure !== undefined) return
    this.changed()
    this.resume?.()
    this.resume = undefined
  }

  private addFrame(part: Part, range: FrameRange): void {
    const { step } = range
    // Only LAMMPS steps count through a whole simulation. VASP numbers its steps from 1 in every run.
    if (this.format === 'lammps-dump' && step !== undefined) {
      this.currentSteps.push(step)
      if (this.steps.has(step)) {
        this.noteOverlap(part, step)
        return
      }
    }
    if (part.kept++ === 0 && this.receiving > 0 && this.frames.length > 0 && !this.isSingle()) this.notice('joined', part, step)
    if (step !== undefined) part.lastStep = step
    this.frames.push({ part, range })
    this.indexed = this.frames.length
  }

  private noteOverlap(part: Part, step: number): void {
    const known = this.notices.some(({ code, source }) => code === 'overlap-skipped' && source === part.source.name)
    if (!known) this.notice('overlap-skipped', part, step)
  }

  private endPart(part: Part, cut: boolean): void {
    if (cut) this.notice('truncated', part, part.lastStep)
    for (const step of this.currentSteps.splice(0)) this.steps.add(step)
    if (++this.receiving < this.parts.length) { this.sourceStarts.push(this.frames.length); return }
    if (this.frames.length === 0) {
      const names = this.parts.map(({ source }) => source.name).join(', ')
      this.fail(new TrajectoryFormatError(names, cut ? 'expected at least one complete frame, but the data ends inside the first one' : 'expected at least one frame, found none'))
      return
    }
    this.complete = true
    void this.worker.terminate()
  }

  private isSingle(): boolean { return this.format === 'lammps-data' || this.format === 'vasp-poscar' }

  private lengthUnit(units: string | undefined, part: Part): 'angstrom' | 'unknown' {
    if (this.format !== 'lammps-dump' && this.format !== 'lammps-data') return 'angstrom'
    if (units === undefined) this.notice('assumed-units', part)
    return units === undefined || units === 'metal' || units === 'real' ? 'angstrom' : 'unknown'
  }

  private notice(code: TrajectoryNoticeCode, part: Part, step?: number): void {
    this.notices.push({ code, source: part.source.name, ...(step === undefined ? {} : { step }) })
  }

  private fail(error: Error): void {
    if (this.failure !== undefined || this.complete || this.closed.signal.aborted) return
    this.failure = { source: this.parts[Math.min(this.receiving, this.parts.length - 1)]!.source.name, error }
    void this.worker.terminate()
    this.resume?.()
    this.settleOpen?.(error)
    this.changed()
  }

  protected estimate(): number | undefined {
    if (this.bytesRead === 0 || this.indexed === 0 || this.isSingle()) return undefined
    return Math.max(this.indexed, Math.round(this.indexed * this.bytesTotal / this.bytesRead))
  }

  protected async load(index: number, signal: AbortSignal): Promise<Omit<Frame, 'index'>> {
    const { part, range } = this.frames[index]!, { start, end, facts } = range, { elements } = this.options
    const codec: Codec = facts !== undefined
      ? { kind: this.format === 'deepmd-raw' ? 'line' : 'rows', facts: { ...facts, atoms: part.atoms[facts.atoms]! } }
      : { kind: this.format as 'lammps-dump' | 'lammps-data' | 'vasp-poscar', ...(elements === undefined ? {} : { elements }) }
    const { checkpoints } = part, next = checkpoints.findIndex(({ output }) => output > start)
    const checkpoint = part.gzip ? checkpoints.at(next < 0 ? -1 : next - 1)! : undefined
    // The first checkpoint past the frame bounds the compressed bytes that can matter; its first byte may be shared.
    const beyond = checkpoints.find(({ output }) => output >= end)
    const from = checkpoint?.input ?? start, to = checkpoint === undefined ? end : beyond === undefined ? part.consumed : beyond.input + 1
    const bytes = await part.cache.read(from, to, signal)
    const { units: _, ...frame } = await this.resources.pool.decode({
      kind: 'decode', source: part.source.name, codec, bytes, from, start, end, base: this.base!, ...(checkpoint === undefined ? {} : { checkpoint }),
    }, signal)
    return frame
  }

  protected async release(): Promise<void> {
    this.resume?.()
    await this.worker.terminate()
    for (const { cache } of this.parts) cache.close()
  }
}
