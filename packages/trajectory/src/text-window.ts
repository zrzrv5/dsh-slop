/** Deflate matches reach back at most this far, so this much output always stays in the window. */
export const HISTORY = 32_768

/**
 * The part of one source's uncompressed text that is in memory. Producers append, the scanner reads,
 * and everything before `keep` is dropped when room is needed.
 */
export class TextWindow {
  buf: Buffer
  /** Uncompressed offset of `buf[0]`. */
  base: number
  /** Bytes of `buf` that hold text. */
  end = 0
  /** Uncompressed offset of the first byte the scanner still needs. */
  keep: number

  constructor(capacity: number, base = 0) {
    this.buf = Buffer.allocUnsafeSlow(capacity)
    this.base = base
    this.keep = base
  }

  /** Uncompressed offset just past the text held. */
  get position(): number { return this.base + this.end }

  /** Make room for `bytes` more, discarding text nobody needs before growing. */
  reserve(bytes: number): void {
    if (this.buf.length - this.end >= bytes) return
    const drop = Math.max(0, Math.min(this.keep - this.base, this.end - HISTORY))
    const kept = this.end - drop
    let target = this.buf
    if (kept + bytes > target.length) target = Buffer.allocUnsafeSlow(Math.max(kept + bytes, target.length * 2))
    this.buf.copy(target, 0, drop, this.end)
    this.buf = target
    this.base += drop
    this.end = kept
  }

  append(bytes: Uint8Array): void {
    this.reserve(bytes.length)
    this.buf.set(bytes, this.end)
    this.end += bytes.length
  }
}
