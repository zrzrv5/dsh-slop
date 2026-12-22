import { MachineIoError, type ByteSource, type FileVersion } from '@dsh-slop/workbench-contract'
import { errorCode } from '../http.ts'

const IDLE_MS = 5_000

/**
 * One version of a file that holds an SSH session only while somebody reads.
 * It opens the file again when needed and refuses to continue in another version of it.
 */
export class IdleSource implements ByteSource {
  /** Bytes delivered so far, for progress before the first frame. */
  delivered = 0
  private current: Promise<ByteSource> | undefined
  private users = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly lifetime = new AbortController()

  constructor(readonly name: string, readonly size: number, readonly version: FileVersion, private readonly open: (signal: AbortSignal) => Promise<ByteSource>, opened?: ByteSource, private readonly idleMs = IDLE_MS) {
    if (opened === undefined) return
    this.current = Promise.resolve(opened)
    this.restLater()
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    return await this.use(async source => {
      const bytes = await source.read(offset, length, signal)
      this.delivered += bytes.byteLength
      return bytes
    })
  }

  async* stream(options: { readonly start?: number; readonly end?: number; readonly signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array, void, void> {
    const source = await this.enter()
    try {
      for await (const bytes of source.stream(options)) {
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
    const source = await this.open(this.lifetime.signal)
    if (source.version === this.version) return source
    await source.close()
    throw new MachineIoError('stale-version', `${this.name} changed on the Machine after it was opened.`)
  }
}
