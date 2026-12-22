import { describe, expect, it } from 'vitest'
import { decodeFrame, encodeFrame, mockTrajectory, type Frame } from '../src/index.ts'

const frame: Frame = {
  index: 3, step: 30_000, positions: Float32Array.from([-5, 0, 1, 250.25, 0, 2, 12.5, 0, 3]), scalars: { energy: -1.5 },
  cell: { vectors: [10, 0, 0, 2, 10, 0, 0, 0, 10], origin: [-1, 0, 0], periodic: [true, true, false] },
  topology: { atomCount: 3, species: [{ label: 'Li', element: 'Li' }, { label: '2' }], types: Uint16Array.from([0, 1, 0]), ids: Uint32Array.from([7, 2, 70_000]) },
}

describe('frame codec', () => {
  it('round-trips an exact frame, including unwrapped coordinates and its own topology', () => {
    expect(decodeFrame(encodeFrame(frame, 'exact'))).toEqual(frame)
  })
  it('keeps quantized positions within half a step of the extent, and flat axes exact', () => {
    const decoded = decodeFrame(encodeFrame(frame, 'quantized'))
    frame.positions.forEach((value, i) => expect(Math.abs(decoded.positions[i]! - value)).toBeLessThanOrEqual([255.25, 0, 2][i % 3]! / 65535 / 2 + 2e-5))
    expect({ ...decoded, positions: undefined }).toEqual({ ...frame, positions: undefined, tolerance: 255.25 / 65535 / 2 })
  })
  it('decodes from an unaligned slice of a larger buffer', () => {
    const message = encodeFrame(frame, 'exact'), padded = new Uint8Array(message.length + 1)
    padded.set(message, 1)
    expect(decodeFrame(padded.subarray(1))).toEqual(frame)
  })
  it('rejects cut, foreign and non-finite input', () => {
    const message = encodeFrame(frame, 'quantized')
    expect(() => decodeFrame(message.slice(0, -4))).toThrow(RangeError)
    expect(() => decodeFrame(new Uint8Array(40))).toThrow(RangeError)
    expect(() => encodeFrame({ index: 0, positions: Float32Array.from([0, Number.NaN, 0]) }, 'quantized')).toThrow('Atom 0')
  })
  it('handles an empty frame', () => {
    expect(decodeFrame(encodeFrame({ index: 0, positions: new Float32Array() }, 'quantized')).positions).toHaveLength(0)
  })
})

describe('mock trajectory', () => {
  it('serves the first frame while loading and refuses frames past the end', async () => {
    const mock = mockTrajectory({ atoms: 100, frames: 10, loadRate: 1 })
    expect(mock.progress.complete).toBe(false)
    expect((await mock.frame(0)).positions).toHaveLength(300)
    await expect(mock.frame(10)).rejects.toThrow(RangeError)
    mock.close()
  })
  it('keeps indexed frames readable after indexing fails', async () => {
    const mock = mockTrajectory({ atoms: 10, frames: 10, loadRate: 1000, failAt: 4 })
    await new Promise<void>(resolve => { mock.onProgress(progress => { if (progress.failure !== undefined) resolve() }) })
    expect(mock.progress).toMatchObject({ indexedFrames: 4, complete: false })
    expect((await mock.frame(3)).index).toBe(3)
    await expect(mock.frame(4)).rejects.toThrow('byte 1024')
    mock.close()
  })
})
