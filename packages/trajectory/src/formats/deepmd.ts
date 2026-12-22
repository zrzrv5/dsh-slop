/** DeePMD-kit system directories: https://docs.deepmodeling.com/projects/deepmd/en/stable/data/system.html */
import type { Cell } from '@dsh-slop/workbench-contract'
import { TrajectoryFormatError } from '../errors.ts'
import { namedSpecies, type AtomList, type KeyedSpecies } from '../frame.ts'
import { cursor, readNumber, tokenAt, words } from '../text.ts'

/** The small files of a DeePMD system, read whole. */
export interface DeepmdParts {
  readonly types: Uint8Array
  readonly typeMap?: Uint8Array
  readonly box?: Uint8Array
  readonly energy?: Uint8Array
  readonly names: { readonly types: string; readonly typeMap: string; readonly box: string; readonly energy: string }
}

export function boxCell(box: ArrayLike<number>): Cell {
  return { vectors: Array.from(box) as unknown as Cell['vectors'], origin: [0, 0, 0], periodic: [true, true, true] }
}

/** Every number in a small file, whatever the line breaks. */
export function allNumbers(source: string, bytes: Uint8Array): Float64Array {
  const buf = Buffer.concat([bytes, Buffer.from('\n')]), values: number[] = []
  let at = 0
  for (;;) {
    while (at < buf.length && buf[at]! <= 32) at++
    if (at >= buf.length) return Float64Array.from(values)
    const value = readNumber(buf, at)
    if (value - value !== 0) throw new TrajectoryFormatError(source, `expected numbers, found ${tokenAt(buf, at)}`, { byte: at })
    values.push(value)
    at = cursor
  }
}

/** `type.raw` holds 0-based types; `type_map.raw` names them. */
export function deepmdAtoms(parts: Pick<DeepmdParts, 'types' | 'typeMap' | 'names'>, elements: readonly string[] | undefined): AtomList {
  const source = allNumbers(parts.names.types, parts.types)
  const bad = source.findIndex(type => !Number.isInteger(type) || type < 0 || type > 0xFFFF)
  if (bad >= 0) throw new TrajectoryFormatError(parts.names.types, `expected types from 0 to 65535, found ${source[bad]} at position ${bad + 1}`)
  if (source.length === 0) throw new TrajectoryFormatError(parts.names.types, 'expected one type per atom, found none')
  const names = parts.typeMap === undefined ? undefined : words(Buffer.from(parts.typeMap.buffer, parts.typeMap.byteOffset, parts.typeMap.byteLength).toString('latin1'))
  const present = [...new Set(source)].sort((a, b) => a - b)
  const species = present.map((type): KeyedSpecies => {
    const key = String(type), name = (names ?? elements)?.[type]
    if (name !== undefined) return namedSpecies(name, key)
    if (names === undefined) return { key, label: key }
    throw new TrajectoryFormatError(parts.names.typeMap, `expected a name for type ${type}, found ${names.length} names`)
  })
  const index = new Map(present.map((type, i) => [type, i]))
  return { species, types: Uint16Array.from(source, type => index.get(type)!) }
}
