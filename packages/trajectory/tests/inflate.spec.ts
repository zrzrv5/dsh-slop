import { constants, crc32, deflateRawSync, gzipSync, type ZlibOptions } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { GzipError, GzipReader, type Checkpoint } from '../src/inflate.ts'
import { TextWindow } from '../src/text-window.ts'
import { dumpText, random } from './helpers.ts'

interface Result { readonly text: Buffer; readonly mode: string; readonly checkpoints: Checkpoint[] }

function inflate(bytes: Uint8Array, { chunk = 65_536, room = 4096 } = {}): Result {
  const window = new TextWindow(1024), reader = new GzipReader(window), parts: Buffer[] = [], checkpoints: Checkpoint[] = []
  let read = 0
  const collect = (): void => { parts.push(Buffer.from(window.buf.subarray(read - window.base, window.end))); read = window.keep = window.position }
  reader.onBlock = () => { if (checkpoints.at(-1)?.output !== window.position) checkpoints.push(reader.checkpoint()) }
  for (let at = 0; at === 0 || at < bytes.length; at += chunk) {
    reader.push(bytes.subarray(at, at + chunk), at + chunk >= bytes.length)
    while (reader.run(room)) collect()
    collect()
  }
  return { text: Buffer.concat(parts), mode: reader.mode, checkpoints }
}

function resume(bytes: Uint8Array, checkpoint: Checkpoint): Buffer {
  const window = new TextWindow(1 << 16), reader = GzipReader.resume(window, checkpoint)
  reader.push(bytes.subarray(checkpoint.input), true)
  while (reader.run(1000)) { /* keep everything: window.keep stays at the start */ }
  return Buffer.from(window.buf.subarray(checkpoint.output - window.base, window.end))
}

const next = random(7)
const samples: Record<string, Buffer> = {
  empty: Buffer.alloc(0),
  text: Buffer.from(dumpText({ atoms: 900, frames: 8 })),
  noise: Buffer.from(Array.from({ length: 150_000 }, () => Math.floor(next() * 256))),
  zeros: Buffer.alloc(200_000),
  // A skewed alphabet forces code lengths beyond both primary lookup tables.
  skewed: Buffer.from(Array.from({ length: 200_000 }, () => Math.min(255, Math.floor(-Math.log2(next() + 1e-9) * 12)))),
  far: Buffer.concat(Array.from({ length: 5 }, () => Buffer.from(Array.from({ length: 32_768 }, (_, i) => i * 7919 % 251)))),
}
const encodings: Record<string, ZlibOptions> = {
  stored: { level: 0 }, fast: { level: 1 }, best: { level: 9 }, small: { level: 6, memLevel: 1 }, fixed: { strategy: constants.Z_FIXED }, huffman: { strategy: constants.Z_HUFFMAN_ONLY }, runs: { strategy: constants.Z_RLE },
}

describe('gzip reader', () => {
  for (const [sample, data] of Object.entries(samples)) {
    it.each(Object.entries(encodings))(`inflates ${sample} data written as %s and resumes at every block`, (_name, options) => {
      const bytes = gzipSync(data, options), { text, mode, checkpoints } = inflate(bytes)
      expect(mode).toBe('end')
      expect(text.equals(data)).toBe(true)
      expect(checkpoints[0]).toMatchObject({ output: 0 })
      const step = Math.ceil(checkpoints.length / 12)
      for (const checkpoint of checkpoints.filter((_, i) => i % step === 0)) expect(resume(bytes, checkpoint).equals(data.subarray(checkpoint.output))).toBe(true)
    })
  }

  it('gives the same result however the input is split', () => {
    const data = samples.text!.subarray(0, 60_000), bytes = gzipSync(data, { memLevel: 2 })
    for (const chunk of [1, 2, 7, 599, 601, 4096]) {
      const { text, mode } = inflate(bytes, { chunk, room: 333 })
      expect(mode).toBe('end')
      expect(text.equals(data)).toBe(true)
    }
  })

  it('reads members one after another, optional header fields and zero padding', () => {
    const body = deflateRawSync('second\n'), trailer = Buffer.alloc(8)
    trailer.writeUInt32LE(crc32('second\n'), 0)
    trailer.writeUInt32LE(7, 4)
    const header = Buffer.concat([Buffer.from([0x1F, 0x8B, 8, 2 | 4 | 8 | 16, 0, 0, 0, 0, 0, 3, 3, 0]), Buffer.from('abcRun.dump\0a comment\0\x12\x34', 'latin1')])
    const bytes = Buffer.concat([gzipSync('first\n'), header, body, trailer, gzipSync(''), gzipSync('third\n'), Buffer.alloc(600)])
    for (const chunk of [1, 5, 65_536]) expect(inflate(bytes, { chunk })).toMatchObject({ mode: 'end', text: Buffer.from('first\nsecond\nthird\n') })
    const { checkpoints } = inflate(bytes)
    expect(resume(bytes, checkpoints[1]!).toString()).toBe('second\nthird\n')
  })

  it('returns only true text for input cut anywhere', () => {
    const data = samples.text!.subarray(0, 9000), bytes = gzipSync(data, { memLevel: 1 })
    let previous = 0
    for (let cut = 0; cut < bytes.length; cut++) {
      const { text, mode } = inflate(bytes.subarray(0, cut), { chunk: 500 })
      expect(mode).toBe('cut')
      expect(text.equals(data.subarray(0, text.length))).toBe(true)
      expect(text.length).toBeGreaterThanOrEqual(previous)
      previous = text.length
    }
    expect(previous).toBe(data.length)
  })

  it('refuses damaged data with a compressed position', () => {
    const data = samples.text!.subarray(0, 40_000), bytes = gzipSync(data)
    const inside = Buffer.from(bytes)
    for (let i = 5000; i < 5040; i++) inside[i]! ^= 0x5A
    const checksum = Buffer.from(bytes)
    checksum[bytes.length - 8]! ^= 1
    const size = Buffer.from(bytes)
    size[bytes.length - 1]! ^= 1
    for (const damaged of [inside, checksum, size, Buffer.concat([bytes, Buffer.from('garbage after the end')])]) expect(() => inflate(damaged)).toThrow(GzipError)
    expect(() => inflate(checksum)).toThrow('checksum')
  })

  it('never hangs or returns wrong data without an error when single bytes are flipped', () => {
    const data = samples.text!.subarray(0, 3000), bytes = gzipSync(data)
    for (let at = 10; at < bytes.length; at++) {
      const damaged = Buffer.from(bytes)
      damaged[at]! ^= 1 << at % 8
      let result: Result | undefined
      try { result = inflate(damaged) } catch (error) { expect(error).toBeInstanceOf(GzipError) }
      if (result?.mode === 'end') expect(result.text.equals(data)).toBe(true)
    }
  })
})
