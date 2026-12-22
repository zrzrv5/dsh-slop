/**
 * gzip/deflate decoding (RFC 1951, RFC 1952) that can stop at any block and resume there later.
 * Node's zlib reports neither block boundaries nor bit positions, which random access needs.
 */
import { crc32 } from 'node:zlib'
import { HISTORY, type TextWindow } from './text-window.ts'

const LIT_BITS = 11
const DIST_BITS = 9
/** Entry layout: bits 0-4 code length, 5-6 kind, then per kind as built in `buildTable`. */
const KIND = 0x60, LENGTH = 0x20, END = 0x40, SUBTABLE = 0x60
/** Longest possible dynamic block header: 17 bits, 19 code lengths, 320 lengths of up to 14 bits. */
const MAX_HEADER = 600
/** One loop turn reads at most three 4-byte words. */
const LOOP_INPUT = 16
/** One loop turn writes at most one match, plus one byte for the literal-pair store. */
const LOOP_OUTPUT = 260

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

// Entry payloads without the code length. Zero length marks a code that must not occur.
const LIT_PAYLOAD = Uint32Array.from({ length: 288 }, (_, symbol) => symbol < 256 ? symbol << 8
  : symbol === 256 ? END : symbol < 286 ? LENGTH | LENGTH_EXTRA[symbol - 257]! << 8 | LENGTH_BASE[symbol - 257]! << 12 : 0xFFFFFFFF)
const DIST_PAYLOAD = Uint32Array.from({ length: 32 }, (_, symbol) => symbol < 30 ? DIST_EXTRA[symbol]! << 8 | DIST_BASE[symbol]! << 12 : 0xFFFFFFFF)
const CODE_PAYLOAD = Uint32Array.from({ length: 19 }, (_, symbol) => symbol << 8)

/** Fill `table` for canonical code lengths. Returns false for an impossible set of lengths. */
function buildTable(table: Uint32Array, tableBits: number, lengths: Uint8Array, from: number, count: number, payload: Uint32Array): boolean {
  const perLength = new Uint16Array(16), next = new Uint16Array(17)
  let longest = 0, used = 0
  for (let i = 0; i < count; i++) {
    const length = lengths[from + i]!
    if (length === 0) continue
    perLength[length]!++
    used++
    if (length > longest) longest = length
  }
  table.fill(0, 0, 1 << tableBits)
  if (used === 0) return true
  let code = 0, left = 1
  for (let length = 1; length <= 15; length++) {
    left = left * 2 - perLength[length]!
    if (left < 0) return false
    next[length] = code
    code = (code + perLength[length]!) << 1
  }
  // RFC 1951 allows one incomplete code: a single symbol of one bit.
  if (left > 0 && (used > 1 || longest > 1)) return false

  let free = 1 << tableBits
  const primary = free, subBits = longest - tableBits
  for (let symbol = 0; symbol < count; symbol++) {
    const length = lengths[from + symbol]!
    if (length === 0) continue
    let forward = next[length]!++, reversed = 0
    for (let i = 0; i < length; i++) { reversed = reversed << 1 | forward & 1; forward >>= 1 }
    const value = payload[symbol]!, entry = value === 0xFFFFFFFF ? 0 : value | length
    if (length <= tableBits) {
      for (let i = reversed; i < primary; i += 1 << length) table[i] = entry
      continue
    }
    const prefix = reversed & primary - 1
    let sub = table[prefix]!
    if (sub === 0) {
      sub = table[prefix] = SUBTABLE | subBits << 8 | free << 12 | 1
      table.fill(0, free, free + (1 << subBits))
      free += 1 << subBits
    }
    for (let i = reversed >>> tableBits; i < 1 << subBits; i += 1 << length - tableBits) table[(sub >>> 12) + i] = entry
  }
  return true
}

/** Merge two short literals into one entry: number-heavy text then decodes about two bytes per lookup. */
function pairLiterals(table: Uint32Array): void {
  // Descending order reads only entries that have not been merged yet: `i >>> length` is below `i`, except at 0.
  for (let i = (1 << LIT_BITS) - 1; i >= 0; i--) {
    const first = table[i]!, firstLength = first & 31
    if ((first & KIND) !== 0 || firstLength === 0 || firstLength >= LIT_BITS) continue
    const second = table[i >>> firstLength]!, secondLength = second & 31
    if ((second & KIND) !== 0 || secondLength === 0 || firstLength + secondLength > LIT_BITS || (second & 0x80) !== 0) continue
    table[i] = firstLength + secondLength | 0x80 | first & 0xFF00 | (second & 0xFF00) << 8
  }
}

function fixedTables(): { lit: Uint32Array; dist: Uint32Array } {
  const lengths = new Uint8Array(288 + 32).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288).fill(5, 288)
  const lit = new Uint32Array(1 << LIT_BITS), dist = new Uint32Array(1 << DIST_BITS)
  buildTable(lit, LIT_BITS, lengths, 0, 288, LIT_PAYLOAD)
  buildTable(dist, DIST_BITS, lengths, 288, 32, DIST_PAYLOAD)
  pairLiterals(lit)
  return { lit, dist }
}

/** A deflate block start inside a gzip stream, with the text before it. */
export interface Checkpoint {
  /** Compressed offset of the byte that holds the first bit. */
  readonly input: number
  /** Bits of that byte that belong to the previous block, 0-7. */
  readonly bit: number
  /** Uncompressed offset. */
  readonly output: number
  /** Up to 32 KiB of text before `output`; shared so decode workers need no copy. */
  readonly history: Uint8Array
}

/** Bytes that are not valid gzip. `offset` counts compressed bytes. */
export class GzipError extends Error {
  readonly offset: number
  constructor(message: string, offset: number) { super(message); this.offset = offset }
}

type Mode = 'member' | 'block' | 'stored' | 'codes' | 'trailer' | 'end' | 'cut'

export class GzipReader {
  /** `end` after a whole member with nothing behind it, `cut` when the input stopped inside one. */
  mode: Mode = 'member'
  onBlock: ((reader: GzipReader) => void) | undefined
  readonly window: TextWindow
  private input: Uint8Array = new Uint8Array(0)
  private view = new DataView(this.input.buffer)
  private at = 0
  /** Compressed offset of `input[0]`. */
  private inputBase: number
  private last = false
  private hold = 0
  private bits = 0
  private lastBlock = false
  private storedLeft = 0
  private members = 0
  /** Text produced by this member, which limits how far a match may reach. */
  private memberSize = 0
  private crc: number | undefined = 0
  private readonly litTable = new Uint32Array((1 << LIT_BITS) + 288 * 16)
  private readonly distTable = new Uint32Array((1 << DIST_BITS) + 32 * 64)
  private lit: Uint32Array = this.litTable
  private dist: Uint32Array = this.distTable
  private static fixed: { lit: Uint32Array; dist: Uint32Array } | undefined

  constructor(window: TextWindow, inputBase = 0) {
    this.window = window
    this.inputBase = inputBase
  }

  /** Continue at `checkpoint`. The first pushed byte must be `input[checkpoint.input]`. */
  static resume(window: TextWindow, checkpoint: Checkpoint): GzipReader {
    const reader = new GzipReader(window, checkpoint.input)
    window.buf.set(checkpoint.history, 0)
    window.end = checkpoint.history.length
    window.base = checkpoint.output - checkpoint.history.length
    window.keep = checkpoint.output
    reader.mode = 'block'
    reader.members = 1
    reader.memberSize = checkpoint.history.length
    // The checksum covers a whole member, which a resumed read does not see.
    reader.crc = undefined
    reader.bits = -checkpoint.bit
    return reader
  }

  /** Compressed bytes fully used so far. */
  get consumed(): number { return this.inputBase + this.at - (this.bits >> 3) }

  /** Valid only from `onBlock`. */
  checkpoint(): Checkpoint {
    const { window } = this, length = Math.min(HISTORY, this.memberSize, window.end)
    const history = new Uint8Array(new SharedArrayBuffer(length))
    history.set(window.buf.subarray(window.end - length, window.end))
    const position = (this.inputBase + this.at) * 8 - this.bits
    return { input: Math.floor(position / 8), bit: position % 8, output: window.position, history }
  }

  push(bytes: Uint8Array, last: boolean): void {
    const rest = this.input.length - this.at
    this.inputBase += this.at
    if (rest > 0) {
      const joined = new Uint8Array(rest + bytes.length)
      joined.set(this.input.subarray(this.at))
      joined.set(bytes, rest)
      bytes = joined
    }
    this.input = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.at = 0
    this.last = last
    if (this.bits < 0 && bytes.length > 0) {
      const skip = -this.bits
      this.hold = bytes[0]! >>> skip
      this.bits = 8 - skip
      this.at = 1
    }
  }

  /**
   * Decode into the window until about `room` more bytes are produced or input runs out.
   * Returns true when it stopped for room and should be called again.
   */
  run(room: number): boolean {
    const { window } = this
    window.reserve(room + LOOP_OUTPUT)
    const start = window.end, limit = start + room
    let checked = start
    const check = (): void => {
      if (this.crc !== undefined && window.end > checked) this.crc = crc32(window.buf.subarray(checked, window.end), this.crc)
      this.memberSize += window.end - checked
      checked = window.end
    }
    for (;;) {
      if (window.end >= limit && this.mode !== 'end' && this.mode !== 'cut') { check(); this.unread(); return true }
      let more: boolean
      switch (this.mode) {
        case 'member': more = this.readMemberHeader(); break
        case 'block':
          check()
          if (!this.lastBlock) this.onBlock?.(this)
          more = this.readBlockHeader()
          break
        case 'stored': more = this.readStored(limit); break
        case 'codes': more = this.readCodes(limit, checked); break
        case 'trailer': check(); more = this.readTrailer(); break
        default: more = false
      }
      if (!more) {
        check()
        this.unread()
        if (this.last && this.mode !== 'end') this.mode = 'cut'
        return false
      }
    }
  }

  private fail(message: string): never { throw new GzipError(message, this.consumed) }

  /** Give whole unused bytes back so that fewer than eight bits are held between calls. */
  private unread(): void {
    if (this.bits < 0) return
    this.at -= this.bits >> 3
    this.bits &= 7
    this.hold &= (1 << this.bits) - 1
  }

  /** False when the input ends first; the caller must not have changed anything it needs again. */
  private need(count: number): boolean {
    while (this.bits < count) {
      if (this.at >= this.input.length) return false
      this.hold |= this.input[this.at++]! << this.bits
      this.bits += 8
    }
    return true
  }

  private take(count: number): number {
    const value = this.hold & (1 << count) - 1
    this.hold >>>= count
    this.bits -= count
    return value
  }

  private readMemberHeader(): boolean {
    const { input } = this
    let at = this.at
    if (this.members > 0) {
      // gzip pads with zeros on some media; anything else after a member must be another member.
      while (at < input.length && input[at] === 0) at++
      this.at = at
      if (at >= input.length) { if (this.last) this.mode = 'end'; return false }
    }
    if (input.length - at < 10) {
      if (!this.last || input.length === at) return false
      if (input[at] !== 0x1F || at + 1 < input.length && input[at + 1] !== 0x8B) this.fail('expected a gzip member (bytes 1f 8b)')
      return false
    }
    if (input[at] !== 0x1F || input[at + 1] !== 0x8B) this.fail('expected a gzip member (bytes 1f 8b)')
    if (input[at + 2] !== 8) this.fail(`unsupported gzip compression method ${input[at + 2]}, expected 8 (deflate)`)
    const flags = input[at + 3]!
    if ((flags & 0xE0) !== 0) this.fail('reserved gzip header flags are set')
    at += 10
    if ((flags & 4) !== 0) {
      if (at + 2 > input.length) return false
      at += 2 + input[at]! + input[at + 1]! * 256
    }
    for (const flag of [8, 16]) {
      if ((flags & flag) === 0) continue
      if (at > input.length) return false
      const zero = input.indexOf(0, at)
      if (zero < 0) return false
      at = zero + 1
    }
    if ((flags & 2) !== 0) at += 2
    if (at > input.length) return false
    this.at = at
    this.members++
    this.memberSize = 0
    this.crc = 0
    this.hold = this.bits = 0
    this.lastBlock = false
    this.mode = 'block'
    return true
  }

  private readTrailer(): boolean {
    this.unread()
    this.hold = this.bits = 0
    if (this.input.length - this.at < 8) return false
    const crc = this.view.getUint32(this.at, true), size = this.view.getUint32(this.at + 4, true)
    if (this.crc !== undefined) {
      if (crc !== this.crc) this.fail('gzip checksum does not match, so the file is damaged')
      if (size !== this.memberSize % 2 ** 32) this.fail('gzip size field does not match the data')
    }
    this.at += 8
    this.mode = 'member'
    return true
  }

  private readBlockHeader(): boolean {
    if (this.lastBlock) { this.mode = 'trailer'; return true }
    this.unread()
    const { at, hold, bits, input } = this
    if (!this.last && input.length - at < MAX_HEADER) return false
    const retry = (): false => { this.at = at; this.hold = hold; this.bits = bits; return false }
    if (!this.need(3)) return retry()
    const last = this.take(1) === 1, type = this.take(2)
    if (type === 3) this.fail('invalid deflate block type')
    if (type === 0) {
      this.take(this.bits & 7)
      if (!this.need(16)) return retry()
      const length = this.take(16)
      if (!this.need(16)) return retry()
      if ((this.take(16) ^ 0xFFFF) !== length) this.fail('stored deflate block has an inconsistent length')
      this.storedLeft = length
      this.mode = 'stored'
    } else {
      if (type === 1) {
        const fixed = GzipReader.fixed ??= fixedTables()
        this.lit = fixed.lit
        this.dist = fixed.dist
      } else if (!this.readTables()) return retry()
      this.mode = 'codes'
    }
    this.lastBlock = last
    return true
  }

  private readTables(): boolean {
    if (!this.need(14)) return false
    const literals = this.take(5) + 257, distances = this.take(5) + 1, codes = this.take(4) + 4
    if (literals > 286 || distances > 30) this.fail('too many deflate symbols')
    const lengths = new Uint8Array(320), order = new Uint8Array(19), table = new Uint32Array(128)
    for (let i = 0; i < codes; i++) {
      if (!this.need(3)) return false
      order[CODE_ORDER[i]!] = this.take(3)
    }
    if (!buildTable(table, 7, order, 0, 19, CODE_PAYLOAD)) this.fail('invalid deflate code lengths')
    for (let i = 0; i < literals + distances;) {
      // Near the end of input fewer than 7 bits can still hold a whole code.
      this.need(7)
      const entry = table[this.hold & 127]!, length = entry & 31, symbol = entry >>> 8
      if (length === 0) { if (this.bits < 7) return false; this.fail('invalid deflate code lengths') }
      if (length > this.bits) return false
      this.take(length)
      if (symbol < 16) { lengths[i++] = symbol; continue }
      const [extra, base] = symbol === 16 ? [2, 3] as const : symbol === 17 ? [3, 3] as const : [7, 11] as const
      if (!this.need(extra)) return false
      const repeat = base + this.take(extra)
      if (symbol === 16 && i === 0 || i + repeat > literals + distances) this.fail('invalid deflate code lengths')
      lengths.fill(symbol === 16 ? lengths[i - 1]! : 0, i, i + repeat)
      i += repeat
    }
    if (lengths[256] === 0) this.fail('deflate block has no end code')
    if (!buildTable(this.litTable, LIT_BITS, lengths, 0, literals, LIT_PAYLOAD)) this.fail('invalid deflate literal codes')
    if (!buildTable(this.distTable, DIST_BITS, lengths, literals, distances, DIST_PAYLOAD)) this.fail('invalid deflate distance codes')
    pairLiterals(this.litTable)
    this.lit = this.litTable
    this.dist = this.distTable
    return true
  }

  private readStored(limit: number): boolean {
    this.unread()
    const { window } = this
    const count = Math.min(this.storedLeft, this.input.length - this.at, limit - window.end)
    window.buf.set(this.input.subarray(this.at, this.at + count), window.end)
    window.end += count
    this.at += count
    this.storedLeft -= count
    if (this.storedLeft === 0) { this.mode = 'block'; return true }
    return window.end >= limit
  }

  private readCodes(limit: number, checked: number): boolean {
    const { input, view, lit, dist, window } = this
    const out = window.buf
    // Matches may reach this member's text only.
    const oldest = Math.max(0, checked - this.memberSize)
    const fastEnd = input.length - LOOP_INPUT
    let { at, hold, bits } = this, to = window.end
    while (to < limit) {
      // Fast path. `hold` always has at least 24 valid bits after a refill, which reads four bytes at once.
      // Anything unusual leaves the state at the start of that symbol for the careful path below.
      while (to < limit && at <= fastEnd) {
        hold |= view.getInt32(at, true) << bits
        at += 31 - bits >> 3
        bits |= 24
        let entry = lit[hold & (1 << LIT_BITS) - 1]!
        if ((entry & KIND) === 0) {
          if (entry === 0) break
          hold >>>= entry // Shifts use the low five bits only, which are the code length.
          bits -= entry & 31
          out[to] = entry >>> 8
          out[to + 1] = entry >>> 16
          to += 1 + (entry >>> 7 & 1)
          // At least 13 bits are left, enough for one more primary entry.
          entry = lit[hold & (1 << LIT_BITS) - 1]!
          if ((entry & KIND) === 0) {
            if (entry === 0) break
            hold >>>= entry
            bits -= entry & 31
            out[to] = entry >>> 8
            out[to + 1] = entry >>> 16
            to += 1 + (entry >>> 7 & 1)
            continue
          }
          hold |= view.getInt32(at, true) << bits
          at += 31 - bits >> 3
          bits |= 24
        }
        if ((entry & KIND) === SUBTABLE) entry = lit[(entry >>> 12) + (hold >>> LIT_BITS & (1 << (entry >>> 8 & 15)) - 1)]!
        if (entry === 0 || (entry & KIND) === END) break
        if ((entry & KIND) === 0) {
          hold >>>= entry
          bits -= entry & 31
          out[to++] = entry >>> 8
          continue
        }
        const startHold = hold, startBits = bits, startAt = at
        hold >>>= entry
        bits -= entry & 31
        const lengthExtra = entry >>> 8 & 15
        let length = (entry >>> 12) + (hold & (1 << lengthExtra) - 1)
        hold >>>= lengthExtra
        bits -= lengthExtra
        hold |= view.getInt32(at, true) << bits
        at += 31 - bits >> 3
        bits |= 24
        let far = dist[hold & (1 << DIST_BITS) - 1]!
        if ((far & KIND) === SUBTABLE) far = dist[(far >>> 12) + (hold >>> DIST_BITS & (1 << (far >>> 8 & 15)) - 1)]!
        hold >>>= far
        bits -= far & 31
        const farExtra = far >>> 8 & 15
        if (bits < farExtra) {
          hold |= view.getInt32(at, true) << bits
          at += 31 - bits >> 3
          bits |= 24
        }
        let from = to - (far >>> 12) - (hold & (1 << farExtra) - 1)
        if (far === 0 || from < oldest) { hold = startHold; bits = startBits; at = startAt; break }
        hold >>>= farExtra
        bits -= farExtra
        if (length > 24 && to - from >= length) {
          out.copyWithin(to, from, from + length)
          to += length
        } else {
          do out[to++] = out[from++]!
          while (--length > 0)
        }
      }
      if (to >= limit || at > fastEnd && !this.last) break

      // Careful path: one symbol, counting every bit. It ends blocks, reports errors and finishes the input.
      this.at = at
      this.hold = hold
      this.bits = bits
      window.end = to
      this.need(15 + 5)
      const entry = lookup(lit, LIT_BITS, this.hold), used = entry & 31
      if (used === 0 && this.bits >= 15) this.fail('invalid deflate literal code')
      if (used === 0 || used > this.bits) return false
      if ((entry & KIND) === 0) {
        this.take(used)
        out[to++] = entry >>> 8
        if ((entry & 0x80) !== 0) out[to++] = entry >>> 16
      } else if ((entry & KIND) === END) {
        this.take(used)
        this.mode = 'block'
        return true
      } else {
        const lengthExtra = entry >>> 8 & 15
        if (used + lengthExtra > this.bits) return false
        this.take(used)
        const length = (entry >>> 12) + this.take(lengthExtra)
        this.need(15)
        const far = lookup(dist, DIST_BITS, this.hold), farUsed = far & 31, farExtra = far >>> 8 & 15
        if (farUsed === 0 && this.bits >= 15) this.fail('invalid deflate distance code')
        if (farUsed === 0 || farUsed > this.bits) return false
        this.take(farUsed)
        if (!this.need(farExtra)) return false
        const from = to - (far >>> 12) - this.take(farExtra)
        if (from < oldest) this.fail('deflate match reaches before the start of the data')
        for (let i = 0; i < length; i++) out[to + i] = out[from + i]!
        to += length
      }
      at = this.at
      hold = this.hold
      bits = this.bits
    }
    this.at = at
    this.hold = hold
    this.bits = bits
    window.end = to
    return to >= limit
  }
}

function lookup(table: Uint32Array, tableBits: number, hold: number): number {
  const entry = table[hold & (1 << tableBits) - 1]!
  return (entry & KIND) === SUBTABLE ? table[(entry >>> 12) + (hold >>> tableBits & (1 << (entry >>> 8 & 15)) - 1)]! : entry
}
