import { describe, expect, it } from 'vitest'
import { countNewlines, cursor, readInteger, readNumber, skipLines } from '../src/text.ts'
import { random } from './helpers.ts'

describe('numbers from bytes', () => {
  it('agrees with JavaScript to single precision', () => {
    const next = random(3)
    const texts = ['0', '-0.0', '+3', '.5', '5.', '1e5', '1E-05', '-1.5e+02', '12345678901234567890', '0.000000000000000000000000123', '1.6342754365334073e+00', '1e-30', '3e30']
    for (let i = 0; i < 5000; i++) {
      const value = (next() - 0.5) * 10 ** Math.floor(next() * 12 - 4)
      texts.push(String(value), value.toFixed(5), value.toExponential(8), value.toPrecision(6))
    }
    for (const text of texts) {
      const read = readNumber(Buffer.from(`  ${text} 7\n`), 0), exact = Number(text)
      expect(Math.abs(read - exact)).toBeLessThanOrEqual(Math.abs(exact) * 1e-14)
      expect(cursor).toBe(text.length + 2)
    }
  })
  it('rejects everything that is not a whole number token', () => {
    for (const text of ['', 'abc', '1.2.3', '1e', '1e+', '-', '.', '1x', '--1', 'nan', 'inf', '0x10', '1,5', '********']) expect(readNumber(Buffer.from(`${text}\n1\n`), 0)).toBeNaN()
    for (const text of ['', '-1', '1.0', '4294967296', '99999999999999999999', '1a']) expect(readInteger(Buffer.from(`${text}\n1\n`), 0)).toBe(-1)
    expect(readInteger(Buffer.from(' 4294967295\r\n'), 0)).toBe(4294967295)
  })
})

describe('line counting', () => {
  it('matches a plain search at every alignment', () => {
    const next = random(5), text = Buffer.from(Array.from({ length: 30_000 }, () => next() < 0.1 ? 10 : 8 + Math.floor(next() * 6)))
    const ends = [...text.keys()].filter(i => text[i] === 10)
    for (const [from, to] of [[0, 30_000], [1, 29_999], [2, 77], [3, 5], [5, 5], [7, 20_001]] as const) expect(countNewlines(text, from, to)).toBe(ends.filter(i => i >= from && i < to).length)
    const ending = ends.length
    for (const lines of [0, 1, 50, ending - 1, ending]) expect(skipLines(text, 0, text.length, lines)).toEqual({ at: lines === 0 ? 0 : ends[lines - 1]! + 1, left: 0 })
    expect(skipLines(text, 0, text.length, ending + 5)).toEqual({ at: text.length, left: 5 })
    const long = Buffer.from('ab\n'.repeat(20_000))
    for (const lines of [4095, 4096, 4097, 19_999, 20_000]) expect(skipLines(long, 0, long.length, lines)).toEqual({ at: lines * 3, left: 0 })
    expect(skipLines(Buffer.alloc(9000, 10), 0, 9000, 8000)).toEqual({ at: 8000, left: 0 })
  })
})
