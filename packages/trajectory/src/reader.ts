import type { ByteSource, Frame, TrajectoryHeader, TrajectoryNotice, TrajectoryProgress, TrajectoryReader } from '@dsh-slop/workbench-contract'
import type { DecodePool } from './pool.ts'
import { NewestFirst, SharedWork, type ByteCache } from './tasks.ts'

/** Shared by every trajectory that one opener opened, so the limits hold for all of them together. */
export interface Resources {
  readonly pool: DecodePool
  readonly blocks: ByteCache<Uint8Array>
  readonly frames: ByteCache<Frame>
  readonly checkpoints: number
  nextId(): string
}

/** Frame reads that may wait for source bytes at once. More than there are threads, because remote reads mostly wait. */
const CONCURRENT_READS = 6

/** Everything about serving frames that does not depend on where they come from. */
export abstract class BaseReader implements TrajectoryReader {
  abstract readonly header: TrajectoryHeader
  /** Closed together with the reader. */
  owned: readonly ByteSource[] = []
  protected readonly resources: Resources
  protected readonly id: string
  protected indexed = 0
  protected complete = false
  protected failure: { readonly source: string; readonly error: Error } | undefined
  protected readonly notices: TrajectoryNotice[] = []
  protected readonly sourceStarts: number[] = []
  protected bytesRead = 0
  protected bytesTotal = 0
  protected readonly closed = new AbortController()
  private current: TrajectoryProgress | undefined
  private readonly listeners = new Set<(progress: TrajectoryProgress) => void>()
  private readonly waiting = new Set<() => void>()
  private readonly work = new SharedWork<number, Frame>()
  private readonly turn = new NewestFirst(CONCURRENT_READS)

  constructor(resources: Resources) {
    this.resources = resources
    this.id = resources.nextId()
  }

  protected abstract load(index: number, signal: AbortSignal): Promise<Omit<Frame, 'index'>>
  protected abstract release(): Promise<void>
  protected abstract estimate(): number | undefined

  get progress(): TrajectoryProgress {
    if (this.current !== undefined) return this.current
    const { bytesRead, bytesTotal, indexed: indexedFrames, complete, notices, sourceStarts, failure } = this
    const estimatedFrames = complete ? indexedFrames : this.estimate()
    return this.current = {
      bytesRead, bytesTotal, indexedFrames, complete, notices: [...notices], sourceStarts: [...sourceStarts],
      ...(estimatedFrames === undefined ? {} : { estimatedFrames }),
      ...(failure === undefined ? {} : { failure: { source: failure.source, message: failure.error.message } }),
    }
  }

  onProgress(listener: (progress: TrajectoryProgress) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  protected changed(): void {
    this.current = undefined
    for (const wake of this.waiting) wake()
    for (const listener of this.listeners) listener(this.progress)
  }

  /** Remember a frame. Callers share the object, so its arrays must not be changed or transferred. */
  protected keep(frame: Frame): void {
    const { topology } = frame
    this.resources.frames.set(this.key(frame.index), frame, frame.positions.byteLength + (topology === undefined ? 0 : topology.types.byteLength + (topology.ids?.byteLength ?? 0)) + 512)
  }

  private key(index: number): string { return `${this.id}/${index}` }

  async frame(index: number, signal?: AbortSignal): Promise<Frame> {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(index) || index < 0) throw new RangeError(`Frame ${index} is not a frame number`)
    await this.untilIndexed(index, signal)
    const held = this.resources.frames.get(this.key(index))
    if (held !== undefined) return held
    return this.work.run(index, signal, shared => {
      const either = AbortSignal.any([shared, this.closed.signal])
      return this.turn.run(either, async () => {
        const frame = { index, ...await this.load(index, either) }
        this.keep(frame)
        return frame
      })
    })
  }

  private async untilIndexed(index: number, signal: AbortSignal | undefined): Promise<void> {
    for (;;) {
      this.closed.signal.throwIfAborted()
      if (index < this.indexed) return
      if (this.complete) throw new RangeError(`Frame ${index} is past the last frame, ${this.indexed - 1}`)
      if (this.failure !== undefined) throw this.failure.error
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => { finish(); resolve() }
        const abort = (): void => { finish(); reject(signal!.reason as Error) }
        const finish = (): void => { this.waiting.delete(wake); signal?.removeEventListener('abort', abort) }
        this.waiting.add(wake)
        signal?.addEventListener('abort', abort, { once: true })
      })
    }
  }

  async close(): Promise<void> {
    if (this.closed.signal.aborted) return
    this.closed.abort(new Error('The trajectory is closed'))
    for (const wake of this.waiting) wake()
    this.listeners.clear()
    this.resources.frames.deletePrefix(`${this.id}/`)
    await this.release()
    await closeAll(this.owned)
  }
}

export async function closeAll(sources: readonly ByteSource[]): Promise<void> {
  await Promise.allSettled(sources.map(source => source.close()))
}
