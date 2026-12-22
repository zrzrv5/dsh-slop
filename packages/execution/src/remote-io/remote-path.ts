import { isUtf8 } from 'node:buffer'
import { MachineIoError } from '@dsh-slop/workbench-contract'

/**
 * Remote names are bytes; the contract carries strings. Valid UTF-8 maps to itself.
 * Any other byte 0xNN becomes the lone surrogate U+DCNN (Python's `surrogateescape`),
 * which UTF-8 text can never contain, so every name survives a round trip.
 * `JSON.stringify` keeps such names; `encodeURIComponent` and `TextEncoder` do not.
 */
export function decodeRemoteName(bytes: Uint8Array): string {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (isUtf8(input)) return input.toString('utf8')
  let text = '', valid = 0, index = 0
  while (index < input.length) {
    const length = sequenceLength(input, index)
    if (length > 0) { index += length; continue }
    text += input.toString('utf8', valid, index) + String.fromCharCode(0xdc00 + input[index]!)
    index += 1
    valid = index
  }
  return text + input.toString('utf8', valid)
}

/** Length of the valid UTF-8 sequence at `index`, or 0. */
function sequenceLength(input: Buffer, index: number): number {
  const lead = input[index]!
  const length = lead < 0x80 ? 1 : lead >= 0xc2 && lead < 0xe0 ? 2 : lead >= 0xe0 && lead < 0xf0 ? 3 : lead >= 0xf0 && lead < 0xf5 ? 4 : 0
  return length > 0 && index + length <= input.length && isUtf8(input.subarray(index, index + length)) ? length : 0
}

export function encodeRemoteName(text: string): Buffer {
  if (!/[\ud800-\udfff]/u.test(text)) return Buffer.from(text, 'utf8')
  const parts: Buffer[] = []
  for (const character of text) {
    const code = character.codePointAt(0)!
    if (code >= 0xdc80 && code <= 0xdcff) parts.push(Buffer.from([code - 0xdc00]))
    else if (code >= 0xd800 && code <= 0xdfff) throw new MachineIoError('unsupported', 'The path contains a character that cannot be a file name.')
    else parts.push(Buffer.from(character, 'utf8'))
  }
  return Buffer.concat(parts)
}

/** Validate an absolute remote path and return its bytes. */
export function remotePathBytes(path: string): Buffer {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) throw new MachineIoError('unsupported', 'A Machine path must be absolute and contain no NUL character.')
  const bytes = encodeRemoteName(path)
  if (bytes.length > 4096) throw new MachineIoError('unsupported', 'The Machine path is longer than 4096 bytes.')
  return bytes
}

export function remoteBasename(path: string): string {
  const trimmed = path.replace(/\/+$/u, '')
  return trimmed === '' ? '/' : trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

export function siblingPath(path: Buffer, name: string): Buffer {
  return Buffer.concat([path.subarray(0, path.lastIndexOf(0x2f) + 1), Buffer.from(name)])
}

export function childPath(directory: Buffer, name: Buffer): Buffer {
  return Buffer.concat(directory.at(-1) === 0x2f ? [directory, name] : [directory, Buffer.from('/'), name])
}

/** One printable line for messages; never used to address a file. */
export function displayPath(path: string | Buffer): string {
  const text = typeof path === 'string' ? path : decodeRemoteName(path)
  return `“${text.replace(/[\p{Cc}\p{Cs}]/gu, '�').slice(0, 512)}”`
}
