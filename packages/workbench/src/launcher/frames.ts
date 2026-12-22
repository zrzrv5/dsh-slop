/** Frames between the launcher and the Host: one type byte, a little-endian length, then the body. */
export const FrameType = {
  /** Terminal bytes, in both directions. */
  data: 0,
  /** Launcher to Host, JSON {@link Hello}. The first frame. */
  hello: 1,
  /** Launcher to Host, JSON `{cols, rows}`. */
  resize: 2,
  /** Host to launcher, JSON `{code}`. The last frame. */
  exit: 3,
} as const

export interface Hello {
  readonly token: string
  readonly session: string
  readonly cols: number
  readonly rows: number
}

export interface Frame {
  readonly type: number
  readonly body: Buffer
}

const HEADER_BYTES = 5
const MAX_FRAME_BYTES = 1024 * 1024

export function frame(type: number, body: Uint8Array | string): Buffer {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body
  const header = Buffer.alloc(HEADER_BYTES)
  header[0] = type
  header.writeUInt32LE(bytes.byteLength, 1)
  return Buffer.concat([header, bytes])
}

/** Returns the complete frames as bytes arrive. Throws when the peer does not speak this protocol. */
export class FrameReader {
  private pending: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): Frame[] {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
    const frames: Frame[] = []
    while (this.pending.length >= HEADER_BYTES) {
      const length = this.pending.readUInt32LE(1)
      if (length > MAX_FRAME_BYTES) throw new Error('Unexpected data on the terminal socket')
      if (this.pending.length < HEADER_BYTES + length) break
      frames.push({ type: this.pending[0]!, body: this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length) })
      this.pending = this.pending.subarray(HEADER_BYTES + length)
    }
    return frames
  }
}
