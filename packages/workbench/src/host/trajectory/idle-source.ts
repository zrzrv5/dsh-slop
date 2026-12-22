import { createHash } from 'node:crypto'
import { MachineIoError, type ByteSource, type FileStat, type FileVersion } from '@dsh-slop/workbench-contract'
import type { FileSnapshot } from '../../protocol.ts'
import { errorCode } from '../http.ts'

const IDLE_MS = 5_000
const HEAD_BYTES = 4 * 1024
/** Runs that start from the same structure begin alike, so the end says more than the beginning. */
const TAIL_BYTES = 64 * 1024

export interface FileAccess {
  open(signal: AbortSignal): Promise<ByteSource>
  /** For checks that repeat. It leaves no session open. */
  peek(signal: AbortSignal): Promise<FileStat>
}

/**
 * A file as it was when it was opened, although it holds an SSH session only while somebody reads.
 * It opens the file again when needed. A file that only grew still has those bytes, so reading goes on up to the
 * original size. A file that was replaced, shortened or rewritten is refused.
 */
export class IdleSource implements ByteSource {
  readonly size: number
  readonly version: FileVersion
  /** Bytes delivered so far, for progress before the first frame. */
  delivered = 0
  /** The file has more bytes now. */
  grown = false
  onGrown: () => void = () => undefined
  private ends: Promise<string | undefined>
  private current: Promise<ByteSource> | undefined
  private users = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly lifetime = new AbortController()

  constructor(readonly name: string, known: FileSnapshot, private readonly access: FileAccess, opened?: ByteSource, private readonly idleMs = IDLE_MS) {
    this.size = known.size
    this.version = known.version
    this.ends = Promise.resolve(known.ends)
    if (opened === undefined) return
    this.current = Promise.resolve(opened)
    if (known.ends === undefined) this.ends = this.use(async source => await endsOf(source, this.size, this.lifetime.signal)).catch(() => undefined)
    else this.restLater()
  }

  /** Enough to find the same content again later, also from another page or after a restart. */
  async snapshot(): Promise<FileSnapshot> {
    const ends = await this.ends
    return { size: this.size, version: this.version, ...(ends === undefined ? {} : { ends }) }
  }

  /** This file as it was at an earlier snapshot. Replaces this source, which is closed also on failure. */
  async at(known: FileSnapshot): Promise<IdleSource> {
    if (known.version === this.version) return this
    try {
      const earlier = new IdleSource(this.name, known, this.access, undefined, this.idleMs)
      await this.use(async source => { await earlier.recognize(source) })
      return earlier
    } finally { await this.close() }
  }

  /** Look for growth without disturbing a read. Throws `stale-version` when the file is no longer the same. */
  async check(): Promise<void> {
    const { signal } = this.lifetime
    signal.throwIfAborted()
    if (this.grown || (await this.access.peek(signal)).version === this.version) return
    const source = await this.access.open(signal)
    try { await this.recognize(source) } finally { await source.close() }
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    return await this.use(async source => {
      const bytes = await source.read(offset, Math.max(0, Math.min(length, this.size - offset)), signal)
      this.delivered += bytes.byteLength
      return bytes
    })
  }

  async* stream({ start = 0, end = this.size, signal }: { readonly start?: number; readonly end?: number; readonly signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array, void, void> {
    const source = await this.enter()
    try {
      for await (const bytes of source.stream({ start, end: Math.min(end, this.size), ...(signal === undefined ? {} : { signal }) })) {
        this.delivered += bytes.byteLength
        yield bytes
      }
    } catch (error) {
      this.distrust(error)
      throw error
    } finally { this.leave() }
  }

  async close(): Promise<void> {
    this.lifetime.abort(new MachineIoError('aborted', 'The file was closed.'))
    await this.rest()
  }

  private async use<T>(run: (source: ByteSource) => Promise<T>): Promise<T> {
    const source = await this.enter()
    try { return await run(source) } catch (error) {
      this.distrust(error)
      throw error
    } finally { this.leave() }
  }

  private async enter(): Promise<ByteSource> {
    this.lifetime.signal.throwIfAborted()
    clearTimeout(this.timer)
    this.users++
    const pending = this.current ??= this.reopen()
    try { return await pending } catch (error) {
      if (this.current === pending) this.current = undefined
      this.leave()
      throw error
    }
  }

  private leave(): void { if (--this.users === 0) this.restLater() }

  private restLater(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.rest() }, this.idleMs)
    this.timer.unref()
  }

  /** After a failed read the handle may be dead, so the next read opens the file again. */
  private distrust(error: unknown): void { if (errorCode(error) !== 'aborted' && !this.lifetime.signal.aborted) void this.rest() }

  private async rest(): Promise<void> {
    clearTimeout(this.timer)
    const held = this.current
    this.current = undefined
    await held?.then(async source => { await source.close() }, () => undefined)
  }

  private async reopen(): Promise<ByteSource> {
    const source = await this.access.open(this.lifetime.signal)
    try { await this.recognize(source) } catch (error) {
      await source.close()
      throw error
    }
    return source
  }

  /** Accept the opened file only when it is unchanged or has only grown. */
  private async recognize(source: ByteSource): Promise<void> {
    if (source.version === this.version) return
    const ends = source.size > this.size ? await this.ends : undefined
    if (ends === undefined || await endsOf(source, this.size, this.lifetime.signal) !== ends) throw new MachineIoError('stale-version', `${this.name} changed after it was opened.`)
    this.growth()
  }

  growth(): void {
    if (this.grown) return
    this.grown = true
    this.onGrown()
  }
}

/** A digest of the first and the last of `size` bytes: two small reads instead of the whole file. */
async function endsOf(source: ByteSource, size: number, signal: AbortSignal): Promise<string> {
  const tail = Math.max(Math.min(HEAD_BYTES, size), size - TAIL_BYTES)
  const [first, last] = await Promise.all([source.read(0, Math.min(HEAD_BYTES, size), signal), source.read(tail, size - tail, signal)])
  return createHash('sha256').update(first).update(last).digest('base64url')
}
