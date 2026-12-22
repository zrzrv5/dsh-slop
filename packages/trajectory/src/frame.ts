/** What parsers produce, and how a frame's atoms are compared with the trajectory's. */
import type { Cell, Species, Topology } from '@dsh-slop/workbench-contract'
import { isElement } from './elements.ts'

/** `key` identifies a species across frames; two LAMMPS types may share one element and stay separate. */
export interface KeyedSpecies extends Species { readonly key: string }

export interface AtomList {
  readonly species: readonly KeyedSpecies[]
  /** Index into `species` per atom. */
  readonly types: Uint16Array
  /** Ascending. Absent means 1..N. */
  readonly ids?: Uint32Array
}

export interface ParsedFrame {
  readonly step?: number
  readonly positions: Float32Array
  readonly cell?: Cell
  readonly scalars?: Readonly<Record<string, number>>
  readonly atoms: AtomList
  /** LAMMPS unit style, when the source states it. */
  readonly units?: string
}

/** A decoded frame on its way to the reader. `topology` is set when it differs from the trajectory's. */
export type DecodedFrame = Omit<ParsedFrame, 'atoms'> & { readonly topology?: Topology }

export function namedSpecies(symbol: string, key = symbol): KeyedSpecies {
  return isElement(symbol) ? { key, label: symbol, element: symbol } : { key, label: symbol }
}

/** Species for source type `type` (1-based) that has no name in the source. */
export function numberedSpecies(type: number, elements: readonly string[] | undefined): KeyedSpecies {
  const symbol = elements?.[type - 1]
  return symbol === undefined ? { key: String(type), label: String(type) } : { key: String(type), label: symbol, element: symbol }
}

export function publicTopology(atoms: AtomList): Topology {
  return {
    atomCount: atoms.types.length,
    species: atoms.species.map(({ label, element }) => element === undefined ? { label } : { label, element }),
    types: Uint16Array.from(atoms.types),
    ...(atoms.ids === undefined ? {} : { ids: Uint32Array.from(atoms.ids) }),
  }
}

/** Express `atoms` in the species order of `base`. Undefined when nothing differs. */
export function compareAtoms(atoms: AtomList, base: AtomList): Topology | undefined {
  const species = [...base.species]
  const toBase = atoms.species.map(entry => {
    const known = species.findIndex(({ key }) => key === entry.key)
    return known >= 0 ? known : species.push(entry) - 1
  })
  const types = toBase.every((target, i) => target === i) ? atoms.types : atoms.types.map(type => toBase[type]!)
  if (sameValues(types, base.types) && sameValues(atoms.ids, base.ids)) return undefined
  return publicTopology({ species, types, ...(atoms.ids === undefined ? {} : { ids: atoms.ids }) })
}

function sameValues(a: Uint16Array | Uint32Array | undefined, b: Uint16Array | Uint32Array | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Copy into shared memory so every worker message carries a reference instead of the arrays. */
export function shareAtoms(atoms: AtomList): AtomList {
  const types = new Uint16Array(new SharedArrayBuffer(atoms.types.byteLength))
  types.set(atoms.types)
  if (atoms.ids === undefined) return { species: atoms.species, types }
  const ids = new Uint32Array(new SharedArrayBuffer(atoms.ids.byteLength))
  ids.set(atoms.ids)
  return { species: atoms.species, types, ids }
}

interface AtomRows { readonly positions: Float32Array<ArrayBuffer>; readonly types: Uint16Array<ArrayBuffer>; readonly ids?: Uint32Array }

/** Sort atoms by id. The result has no ids when they are exactly 1..N; `duplicate` names an id used twice. */
export function orderByIds(ids: Uint32Array, positions: Float32Array<ArrayBuffer>, types: Uint16Array<ArrayBuffer>): AtomRows | { readonly duplicate: number } {
  const count = ids.length
  let ascending = true, consecutive = true
  for (let i = 0; i < count; i++) {
    if (ids[i] !== i + 1) consecutive = false
    if (i > 0 && ids[i]! <= ids[i - 1]!) ascending = false
  }
  if (consecutive) return { positions, types }
  if (ascending) return { positions, types, ids }

  const complete = invert(ids), order = complete ?? sortedOrder(ids)
  const result = { positions: new Float32Array(count * 3), types: new Uint16Array(count), ids: new Uint32Array(count) }
  for (let i = 0; i < count; i++) {
    const from = order[i]!
    result.positions[i * 3] = positions[from * 3]!
    result.positions[i * 3 + 1] = positions[from * 3 + 1]!
    result.positions[i * 3 + 2] = positions[from * 3 + 2]!
    result.types[i] = types[from]!
    result.ids[i] = ids[from]!
    if (i > 0 && result.ids[i] === result.ids[i - 1]) return { duplicate: result.ids[i]! }
  }
  return complete === undefined ? result : { positions: result.positions, types: result.types }
}

/** Row of each id when `ids` holds every one of 1..N, which needs no sorting. */
function invert(ids: Uint32Array): Uint32Array | undefined {
  const rows = new Uint32Array(ids.length).fill(0xFFFFFFFF)
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!
    if (id < 1 || id > ids.length || rows[id - 1] !== 0xFFFFFFFF) return undefined
    rows[id - 1] = i
  }
  return rows
}

function sortedOrder(ids: Uint32Array): Uint32Array {
  const rowBits = 2 ** 21
  if (ids.length > rowBits) return Uint32Array.from(ids.keys()).sort((a, b) => ids[a]! - ids[b]!)
  // A plain numeric sort of (id, row) pairs is several times faster than one with a comparator.
  return Uint32Array.from(Float64Array.from(ids, (id, row) => id * rowBits + row).sort(), pair => pair % rowBits)
}
