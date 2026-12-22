/** Raw bytes of one source in blocks of shared memory: filled by the first pass, read again by seeks. */
import type { ByteSource } from '@dsh-slop/workbench-contract'
import { SharedWork, type ByteCache } from './tasks.ts'

const BLOCK = 1 << 20

export class SourceCache {
  private readonly source: ByteSource
  private readonly blocks: ByteCache<Uint8Array>
  private readonly prefix: string
  private readonly fetches = new SharedWork<number, Uint8Array>()
  /** The block the first pass is filling. */
  private writing: Uint8Array | undefined
  private written = 0

  constructor(source: ByteSource, blocks: ByteCache<Uint8Array>, prefix: string) {
    this.source = source
    this.blocks = blocks
    this.prefix = prefix
  }

  /** Append bytes of the first pass. The returned views are shared memory and stay valid after eviction. */
  write(bytes: Uint8Array): Uint8Array[] {
    const views: Uint8Array[] = []
    for (let at = 0; at < bytes.length;) {
      const block = Math.floor(this.written / BLOCK), offset = this.written % BLOCK
      this.writing ??= this.allocate(block)
      const count = Math.min(bytes.length - at, this.writing.length - offset)
      if (count === 0) throw new RangeError(`${this.source.name} is longer than the ${this.source.size} bytes it had when opened`)
      this.writing.set(bytes.subarray(at, at + count), offset)
      views.push(this.writing.subarray(offset, offset + count))
      at += count
      this.written += count
      if (offset + count === this.writing.length) {
        this.blocks.set(this.prefix + block, this.writing, this.writing.length)
        this.writing = undefined
      }
    }
    return views
  }

  /** Source bytes `[from, to)` as consecutive views of shared memory. */
  async read(from: number, to: number, signal: AbortSignal): Promise<Uint8Array[]> {
    const blocks: Promise<Uint8Array>[] = [], first = Math.floor(from / BLOCK)
    for (let block = first; block * BLOCK < to; block++) blocks.push(this.block(block, Math.min(BLOCK, to - block * BLOCK), signal))
    return (await Promise.all(blocks)).map((bytes, i) => {
      const start = (first + i) * BLOCK
      return bytes.subarray(Math.max(0, from - start), Math.min(BLOCK, to - start))
    })
  }

  private async block(block: number, needed: number, signal: AbortSignal): Promise<Uint8Array> {
    const { writing } = this
    if (writing !== undefined && block === Math.floor(this.written / BLOCK) && this.written % BLOCK >= needed) return writing
    const key = this.prefix + block, held = this.blocks.get(key)
    if (held !== undefined) return held
    return this.fetches.run(block, signal, async shared => {
      const target = this.allocate(block), bytes = await this.source.read(block * BLOCK, target.length, shared)
      if (bytes.length !== target.length) throw new RangeError(`${this.source.name} is shorter than the ${this.source.size} bytes it had when opened`)
      target.set(bytes)
      this.blocks.set(key, target, target.length)
      return target
    })
  }

  private allocate(block: number): Uint8Array {
    return new Uint8Array(new SharedArrayBuffer(Math.max(0, Math.min(BLOCK, this.source.size - block * BLOCK))))
  }

  close(): void {
    this.writing = undefined
    this.blocks.deletePrefix(this.prefix)
  }
}
