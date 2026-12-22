/** Reading numbers and lines straight from bytes. */
import { IncompleteError, TrajectoryFormatError } from './errors.ts'

const POW10 = Float64Array.from({ length: 23 }, (_, i) => Number(`1e${i}`))
const NEWLINE = 10, SPACE = 32

/** Where the last `readNumber` or `readInteger` stopped. Module state avoids an allocation per number. */
export let cursor = 0

/** Read one whitespace-delimited number at or after `at` on this line. NaN when there is none; `cursor` is then at the bad token. */
export function readNumber(buf: Uint8Array, at: number): number {
  let c = buf[at]!
  while (c <= SPACE && c !== NEWLINE) c = buf[++at]!
  const start = at
  let negative = false
  if (c === 45) { negative = true; c = buf[++at]! } else if (c === 43) c = buf[++at]!
  let value = 0, digits = 0, scale = 0
  while (c >= 48 && c <= 57) { value = value * 10 + c - 48; digits++; c = buf[++at]! }
  if (c === 46) {
    const point = at
    c = buf[++at]!
    while (c >= 48 && c <= 57) { value = value * 10 + c - 48; c = buf[++at]! }
    scale = at - point - 1
    digits += scale
  }
  if (digits === 0) { cursor = start; return Number.NaN }
  if (c > SPACE) {
    if (c !== 101 && c !== 69) { cursor = start; return Number.NaN }
    c = buf[++at]!
    let down = false, exponent = 0
    if (c === 45) { down = true; c = buf[++at]! } else if (c === 43) c = buf[++at]!
    if (!(c >= 48 && c <= 57)) { cursor = start; return Number.NaN }
    while (c >= 48 && c <= 57) { exponent = exponent * 10 + c - 48; c = buf[++at]! }
    if (c > SPACE) { cursor = start; return Number.NaN }
    scale -= down ? -exponent : exponent
  }
  cursor = at
  if (scale > 0) value = scale <= 22 ? value / POW10[scale]! : value * 10 ** -scale
  else if (scale < 0) value *= scale >= -22 ? POW10[-scale]! : 10 ** -scale
  return negative ? -value : value
}

/** Read a non-negative integer of at most 32 bits. -1 when the token is anything else. */
export function readInteger(buf: Uint8Array, at: number): number {
  let c = buf[at]!
  while (c <= SPACE && c !== NEWLINE) c = buf[++at]!
  const start = at
  let value = 0
  while (c >= 48 && c <= 57) { value = value * 10 + c - 48; c = buf[++at]! }
  if (at === start || c > SPACE || value > 0xFFFFFFFF) { cursor = start; return -1 }
  cursor = at
  return value
}

/** Read the token at or after `at` as text; empty at the end of the line. */
export function readWord(buf: Buffer, at: number): string {
  while (buf[at]! <= SPACE && buf[at] !== NEWLINE) at++
  const start = at
  while (buf[at]! > SPACE) at++
  cursor = at
  return buf.toString('latin1', start, at)
}

/** Index just past the newline that ends the line at `at`. The caller guarantees there is one. */
export function nextLine(buf: Uint8Array, at: number): number {
  while (buf[at] !== NEWLINE) at++
  return at + 1
}

/** Number of newlines in `[from, to)`, four bytes at a time. */
export function countNewlines(buf: Uint8Array, from: number, to: number): number {
  let count = 0
  while (from < to && (buf.byteOffset + from & 3) !== 0) if (buf[from++] === NEWLINE) count++
  if (from >= to) return count
  const words = new Int32Array(buf.buffer, buf.byteOffset + from, to - from >> 2)
  for (let i = 0; i < words.length; i++) {
    const x = words[i]! ^ 0x0A0A0A0A
    // The high bit of each byte is set exactly when that byte was a newline.
    const hits = ~((x & 0x7F7F7F7F) + 0x7F7F7F7F | x | 0x7F7F7F7F)
    if (hits !== 0) count += Math.imul(hits >>> 7, 0x01010101) >>> 24
  }
  for (from += words.length * 4; from < to; from++) if (buf[from] === NEWLINE) count++
  return count
}

/** Skip up to `lines` lines. `left` is how many were not reached before `to`. */
export function skipLines(buf: Buffer, from: number, to: number, lines: number): { at: number; left: number } {
  // A block of `lines` bytes holds at most that many newlines, so whole blocks can be counted instead of searched.
  while (lines >= 4096 && from < to) {
    const step = Math.min(to, from + lines)
    lines -= countNewlines(buf, from, step)
    from = step
  }
  // Only blocks made of nothing but newlines reach zero here, and those end right after one.
  while (lines > 0) {
    const end = from < to ? buf.indexOf(NEWLINE, from) : -1
    if (end < 0 || end >= to) return { at: to, left: lines }
    from = end + 1
    lines--
  }
  return { at: from, left: 0 }
}

/** One frame's text. `buf[to - 1]` is always a newline. `base` is the source offset of `buf[0]`. */
export interface TextSpan {
  readonly source: string
  readonly buf: Buffer
  readonly from: number
  readonly to: number
  readonly base: number
}

/** Whole lines as strings, for headers. Atom tables never go through this. */
export class LineReader {
  readonly span: TextSpan
  /** Index of the next line. */
  at: number
  /** Index of the line last returned. */
  lineStart: number
  constructor(span: TextSpan, at = span.from) { this.span = span; this.at = this.lineStart = at }

  /** The next newline-terminated line without its ending, or undefined when the text stops first. */
  next(): string | undefined {
    const { buf, to } = this.span
    if (this.at >= to) return undefined
    const end = buf.indexOf(NEWLINE, this.at)
    if (end < 0 || end >= to) return undefined
    this.lineStart = this.at
    this.at = end + 1
    return buf.toString('latin1', this.lineStart, end > this.lineStart && buf[end - 1] === 13 ? end - 1 : end)
  }

  require(what: string): string {
    const line = this.next()
    if (line === undefined) throw new IncompleteError(this.span.source, `the text ends where ${what} was expected`, { byte: this.span.base + this.at })
    return line
  }

  /** `count` finite numbers from the start of `line`. */
  numbers(line: string, count: number, what: string): number[] {
    const values = words(line).slice(0, count).map(Number)
    if (values.length < count || !values.every(Number.isFinite)) this.fail(`expected ${what}, found ${quote(line)}`)
    return values
  }

  /** A count that later sizes an allocation. */
  count(line: string, what: string): number {
    const value = Number(line.trim())
    if (line.trim() === '' || !Number.isInteger(value) || value < 0 || value > MAX_ATOMS) this.fail(`expected ${what} between 0 and ${MAX_ATOMS}, found ${quote(line)}`)
    return value
  }

  fail(detail: string): never { throw new TrajectoryFormatError(this.span.source, detail, { byte: this.span.base + this.lineStart }) }
}

/** Far above any system a browser can draw; stops a damaged header from reserving all memory. */
export const MAX_ATOMS = 100_000_000

export const words = (line: string): string[] => line.trim().split(/\s+/u).filter(word => word !== '')

export const quote = (text: string): string => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text)

/** The token at `at`, for messages. */
export function tokenAt(buf: Buffer, at: number): string {
  let end = at
  while (end < buf.length && end < at + 81 && buf[end]! > SPACE) end++
  return end === at ? 'the end of the line' : quote(buf.toString('latin1', at, end))
}
