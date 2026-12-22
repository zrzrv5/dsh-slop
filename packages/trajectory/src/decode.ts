/** Turn the bytes of one frame into a frame. Runs in a worker. */
import { TrajectoryFormatError } from './errors.ts'
import { parseDataFile } from './formats/lammps-data.ts'
import { parseDumpFrame } from './formats/lammps-dump.ts'
import { npyValues } from './formats/npy.ts'
import { parseNumberLine, parseTable, withFacts } from './formats/table.ts'
import { parsePoscar } from './formats/vasp.ts'
import { compareAtoms, type DecodedFrame, type ParsedFrame } from './frame.ts'
import { GzipReader } from './inflate.ts'
import type { Codec, DecodeRequest } from './protocol.ts'
import { TextWindow } from './text-window.ts'

/** Parse the text `[start, end)`, which `window` must hold. */
export function parseText(source: string, codec: Exclude<Codec, { kind: 'npy' }>, window: TextWindow, start: number, end: number): ParsedFrame {
  let to = end - window.base
  const ended = to > 0 && window.buf[to - 1] === 10
  // Parsers stop at newlines only, so the last line always gets one.
  if (!ended && to === window.buf.length) { window.reserve(1); to = end - window.base }
  const { buf, base } = window, covered = buf[to]!
  if (!ended) buf[to++] = 10
  const span = { source, buf, from: start - base, to, base }
  const parse = (): ParsedFrame => {
    switch (codec.kind) {
      case 'lammps-dump': return parseDumpFrame(span, codec.elements)
      case 'lammps-data': return parseDataFile(span, codec.elements)
      case 'vasp-poscar': return parsePoscar(span, codec.elements)
      case 'rows': return parseTable(span, codec.facts)
      case 'line': return parseNumberLine(span, codec.facts)
    }
  }
  try {
    return parse()
  } finally {
    if (!ended) buf[to - 1] = covered
  }
}

/** Reused between frames of similar size; anything larger is released after use. */
const SCRATCH = 64 << 20
let scratch: TextWindow | undefined

export function decodeFrame(request: DecodeRequest): DecodedFrame {
  const { source, codec, bytes, start, end } = request
  let parsed: ParsedFrame
  if (codec.kind === 'npy') {
    const positions = Float32Array.from(npyValues(joined(bytes), codec.itemSize)), bad = positions.findIndex(value => !Number.isFinite(value))
    if (bad >= 0) throw new TrajectoryFormatError(source, `atom ${Math.floor(bad / 3) + 1}: expected finite coordinates, found ${positions[bad]}`, { byte: start + bad * codec.itemSize })
    parsed = withFacts(positions, codec.facts)
  } else {
    const window = load(request)
    if (window.position < end) throw new TrajectoryFormatError(source, 'the text of an indexed frame could not be read again', { byte: window.position })
    parsed = parseText(source, codec, window, start, end)
    if (window.buf.length > SCRATCH) scratch = undefined
  }
  const { atoms, ...frame } = parsed, topology = compareAtoms(atoms, request.base)
  return { ...frame, ...(topology === undefined ? {} : { topology }) }
}

function load({ bytes, from, checkpoint, start, end }: DecodeRequest): TextWindow {
  const window = scratch ??= new TextWindow(4 << 20)
  window.end = 0
  window.base = window.keep = from
  if (checkpoint === undefined) {
    for (const chunk of bytes) window.append(chunk)
    return window
  }
  const reader = GzipReader.resume(window, checkpoint)
  window.keep = start
  for (const [i, chunk] of bytes.entries()) {
    reader.push(chunk, i === bytes.length - 1)
    while (window.position < end && reader.run(Math.min(end - window.position, 1 << 20))) { /* keep inflating */ }
  }
  return window
}

function joined(chunks: readonly Uint8Array[]): Uint8Array {
  const [only] = chunks
  if (chunks.length === 1 && only !== undefined) return only
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) { result.set(chunk, at); at += chunk.length }
  return result
}
