import { abortable, throwIfAborted } from './abort.ts'

/** Every SFTP server must accept requests of this size. */
export const READ_CHUNK_BYTES = 32 * 1024
/** 2 MiB in flight, which is also OpenSSH's own channel window. */
export const READ_WINDOW = 64

/** One read request. An empty result means end of file; a short one is completed by further requests. */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>

export interface PipelinedReadOptions {
  readonly start?: number
  /** Exclusive. Without it, reading continues to end of file. */
  readonly end?: number
  /** Requests kept in flight, asked again for every chunk. */
  readonly window?: () => number
  /** Requests allowed before the first chunk arrives. The window then doubles up to `window`. */
  readonly initialWindow?: number
  readonly signal?: AbortSignal
}

/**
 * Yield a byte range in order while keeping several requests in flight. New requests are
 * issued only as chunks are consumed, so a slow or finished consumer stops the transfer.
 */
export async function* readPipelined(readAt: ReadAt, options: PipelinedReadOptions = {}): AsyncGenerator<Uint8Array, void, void> {
  const { end = Number.POSITIVE_INFINITY, window = () => READ_WINDOW, signal } = options
  let ramp = options.initialWindow ?? Number.POSITIVE_INFINITY
  let next = options.start ?? 0
  const queue: Promise<{ readonly parts: readonly Uint8Array[]; readonly ended: boolean }>[] = []
  const chunk = async (offset: number, length: number) => {
    const parts: Uint8Array[] = []
    for (let done = 0; done < length;) {
      const part = await readAt(offset + done, length - done)
      if (part.byteLength === 0) return { parts, ended: true }
      parts.push(part)
      done += part.byteLength
      if (signal?.aborted === true) break
    }
    return { parts, ended: false }
  }
  while (true) {
    throwIfAborted(signal)
    const allowed = Math.min(ramp, window())
    while (queue.length < allowed && next < end) {
      const length = Math.min(READ_CHUNK_BYTES, end - next)
      const work = chunk(next, length)
      work.catch(() => undefined) // Reported when its turn comes, if it does.
      queue.push(work)
      next += length
    }
    const head = queue.shift()
    if (head === undefined) return
    const { parts, ended } = await abortable(head, signal)
    yield* parts
    if (ended) return
    ramp *= 2
  }
}

/** Read `length` bytes into one array, or fewer at end of file. */
export async function readRange(readAt: ReadAt, offset: number, length: number, options: Pick<PipelinedReadOptions, 'signal' | 'window'> = {}): Promise<Uint8Array> {
  const result = new Uint8Array(length)
  let filled = 0
  for await (const part of readPipelined(readAt, { ...options, start: offset, end: offset + length })) {
    result.set(part, filled)
    filled += part.byteLength
  }
  return filled === length ? result : result.slice(0, filled)
}
