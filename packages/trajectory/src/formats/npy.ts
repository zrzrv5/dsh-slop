/** NumPy `.npy` arrays of floats: https://numpy.org/doc/stable/reference/generated/numpy.lib.format.html */
import { TrajectoryFormatError } from '../errors.ts'

export interface NpyArray {
  readonly shape: readonly number[]
  readonly itemSize: 4 | 8
  /** Offset of the first value. */
  readonly data: number
}

/** Longest header NumPy itself accepts without being told to trust the file. */
export const NPY_HEADER = 10_000 + 12

export function readNpyHeader(source: string, bytes: Uint8Array): NpyArray {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length < 12 || buf.toString('latin1', 0, 6) !== '\u0093NUMPY') throw new TrajectoryFormatError(source, 'expected a NumPy .npy file', { byte: 0 })
  const long = buf[6]! >= 2, start = long ? 12 : 10, data = start + (long ? buf.readUInt32LE(8) : buf.readUInt16LE(8))
  if (data > buf.length) throw new TrajectoryFormatError(source, 'the .npy header is cut off or too long', { byte: buf.length })
  const header = buf.toString('latin1', start, data)
  const type = /'descr':\s*'([^']*)'/u.exec(header)?.[1], order = /'fortran_order':\s*(True|False)/u.exec(header)?.[1], shape = /'shape':\s*\(([^)]*)\)/u.exec(header)?.[1]
  if (type !== '<f8' && type !== '<f4') throw new TrajectoryFormatError(source, `expected little-endian float32 or float64 values, found ${type ?? 'no "descr"'}`, { byte: start })
  if (order !== 'False') throw new TrajectoryFormatError(source, 'expected C order, found Fortran order', { byte: start })
  const sizes = (shape ?? '').split(',').map(size => size.trim()).filter(size => size !== '').map(Number)
  if (shape === undefined || !sizes.every(size => Number.isSafeInteger(size) && size >= 0)) throw new TrajectoryFormatError(source, 'expected an array shape', { byte: start })
  return { shape: sizes, itemSize: type === '<f8' ? 8 : 4, data }
}

/** Values as doubles. `bytes` may start at any alignment. */
export function npyValues(bytes: Uint8Array, itemSize: 4 | 8): Float64Array | Float32Array {
  const aligned = bytes.byteOffset % itemSize === 0 ? bytes : Uint8Array.from(bytes)
  const count = Math.floor(aligned.byteLength / itemSize)
  return itemSize === 8 ? new Float64Array(aligned.buffer, aligned.byteOffset, count) : new Float32Array(aligned.buffer, aligned.byteOffset, count)
}
