/**
 * Binary frame transport between Host and browser, little-endian.
 * `quantized` stores uint16 per axis over the frame's own bounds: about 1/65535 of the extent, for display and playback.
 * `exact` stores float32, for measurement.
 */
import type { Cell, Frame, Topology } from './trajectory.ts'

const MAGIC = 0x31465453 // "STF1"
const HEADER = 12
export type FrameEncoding = 'quantized' | 'exact'
interface FrameMeta {
  index: number; step?: number; cell?: Cell; scalars?: Readonly<Record<string, number>>
  atoms: number; encoding: FrameEncoding; min?: number[]; extent?: number[]
  topology?: { species: Topology['species']; ids: boolean }
}

const aligned = (n: number): number => (n + 3) & ~3
const bytes = (view: ArrayBufferView): Uint8Array => new Uint8Array(view.buffer, view.byteOffset, view.byteLength)

export function encodeFrame(frame: Frame, encoding: FrameEncoding): Uint8Array<ArrayBuffer> {
  const { positions, topology } = frame
  if (positions.length % 3 !== 0) throw new RangeError('Positions must hold three values per atom')
  const atoms = positions.length / 3
  if (topology !== undefined && topology.types.length !== atoms) throw new RangeError('Frame topology does not match its positions')
  const meta: FrameMeta = {
    index: frame.index, atoms, encoding,
    ...(frame.step === undefined ? {} : { step: frame.step }),
    ...(frame.cell === undefined ? {} : { cell: frame.cell }),
    ...(frame.scalars === undefined ? {} : { scalars: frame.scalars }),
    ...(topology === undefined ? {} : { topology: { species: topology.species, ids: topology.ids !== undefined } }),
  }
  let body: Uint8Array = bytes(positions)
  if (encoding === 'quantized') {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < positions.length; i++) {
      const value = positions[i]!, axis = i % 3
      if (!Number.isFinite(value)) throw new RangeError(`Atom ${Math.floor(i / 3)} has a non-finite coordinate`)
      if (value < min[axis]!) min[axis] = value
      if (value > max[axis]!) max[axis] = value
    }
    if (atoms === 0) { min.fill(0); max.fill(0) }
    const extent = max.map((value, axis) => value - min[axis]!)
    const packed = new Uint16Array(positions.length)
    for (let i = 0; i < positions.length; i++) {
      const axis = i % 3, size = extent[axis]!
      packed[i] = size === 0 ? 0 : Math.round((positions[i]! - min[axis]!) / size * 65535)
    }
    meta.min = min; meta.extent = extent; body = bytes(packed)
  }
  const json = new TextEncoder().encode(JSON.stringify(meta))
  const sections = [json, body, ...(topology === undefined ? [] : [bytes(topology.types), ...(topology.ids === undefined ? [] : [bytes(topology.ids)])])]
  const out = new Uint8Array(HEADER + sections.reduce((total, section) => total + aligned(section.byteLength), 0))
  const view = new DataView(out.buffer)
  view.setUint32(0, MAGIC, true); view.setUint32(4, json.byteLength, true); view.setUint32(8, out.byteLength, true)
  let offset = HEADER
  for (const section of sections) { out.set(section, offset); offset += aligned(section.byteLength) }
  return out
}

/** @throws RangeError for a message that is not one complete frame. */
export function decodeFrame(message: Uint8Array): Frame {
  // Typed arrays need alignment that a slice of a larger buffer may not have.
  const data = message.byteOffset % 4 === 0 ? message : message.slice()
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (data.byteLength < HEADER || view.getUint32(0, true) !== MAGIC || view.getUint32(8, true) !== data.byteLength) throw new RangeError('Not a complete trajectory frame')
  const jsonLength = view.getUint32(4, true)
  if (jsonLength > data.byteLength - HEADER) throw new RangeError('Not a complete trajectory frame')
  const meta = JSON.parse(new TextDecoder().decode(data.subarray(HEADER, HEADER + jsonLength))) as FrameMeta
  let offset = data.byteOffset + HEADER + aligned(jsonLength)
  const end = data.byteOffset + data.byteLength
  const take = (byteLength: number): number => {
    const start = offset
    offset += aligned(byteLength)
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || offset > end) throw new RangeError('Not a complete trajectory frame')
    return start
  }
  const count = meta.atoms * 3
  let positions: Float32Array, tolerance: number | undefined
  if (meta.encoding === 'exact') positions = new Float32Array(data.buffer, take(count * 4), count).slice()
  else {
    const packed = new Uint16Array(data.buffer, take(count * 2), count)
    const { min, extent } = meta
    if (min?.length !== 3 || extent?.length !== 3) throw new RangeError('Quantized frame has no bounds')
    tolerance = Math.max(...extent) / 65535 / 2
    positions = new Float32Array(count)
    for (let i = 0; i < count; i++) positions[i] = min[i % 3]! + packed[i]! / 65535 * extent[i % 3]!
  }
  let topology: Topology | undefined
  if (meta.topology !== undefined) {
    const types = new Uint16Array(data.buffer, take(meta.atoms * 2), meta.atoms).slice()
    const ids = meta.topology.ids ? new Uint32Array(data.buffer, take(meta.atoms * 4), meta.atoms).slice() : undefined
    topology = { atomCount: meta.atoms, species: meta.topology.species, types, ...(ids === undefined ? {} : { ids }) }
  }
  return {
    index: meta.index, positions,
    ...(tolerance === undefined ? {} : { tolerance }),
    ...(meta.step === undefined ? {} : { step: meta.step }),
    ...(meta.cell === undefined ? {} : { cell: meta.cell }),
    ...(meta.scalars === undefined ? {} : { scalars: meta.scalars }),
    ...(topology === undefined ? {} : { topology }),
  }
}
