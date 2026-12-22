/** Small structures with real bonding, for looking at bonds and lighting. */
import type { Cell, Frame, Topology } from '@dsh-slop/workbench-contract'

const random = (seed: number) => (): number => { seed = Math.imul(seed ^ seed >>> 15, seed | 1); seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61); return ((seed ^ seed >>> 14) >>> 0) / 2 ** 32 }

interface Atom { readonly element: string; readonly at: readonly [number, number, number] }

function build(atoms: readonly Atom[], cell: Cell): { topology: Topology; frame: Frame } {
  const elements = [...new Set(atoms.map(atom => atom.element))]
  return {
    topology: { atomCount: atoms.length, species: elements.map(element => ({ label: element, element })), types: Uint16Array.from(atoms, atom => elements.indexOf(atom.element)) },
    frame: { index: 0, positions: Float32Array.from(atoms.flatMap(atom => atom.at)), cell },
  }
}

/** Cubic SrTiO3 (perovskite). */
export function crystal(cells: number): { topology: Topology; frame: Frame } {
  const a = 3.905, basis: readonly Atom[] = [
    { element: 'Sr', at: [0, 0, 0] }, { element: 'Ti', at: [0.5, 0.5, 0.5] }, { element: 'O', at: [0.5, 0.5, 0] }, { element: 'O', at: [0.5, 0, 0.5] }, { element: 'O', at: [0, 0.5, 0.5] },
  ]
  const atoms: Atom[] = []
  for (let x = 0; x < cells; x++) for (let y = 0; y < cells; y++) for (let z = 0; z < cells; z++) {
    for (const { element, at } of basis) atoms.push({ element, at: [(x + at[0]) * a, (y + at[1]) * a, (z + at[2]) * a] })
  }
  const edge = a * cells
  return build(atoms, { vectors: [edge, 0, 0, 0, edge, 0, 0, 0, edge], origin: [0, 0, 0], periodic: [true, true, true] })
}

/** Randomly turned water molecules at liquid density. Hydrogens may lie outside the cell. */
export function water(molecules: number): { topology: Topology; frame: Frame } {
  const next = random(7), side = Math.ceil(Math.cbrt(molecules)), spacing = 3.1, edge = side * spacing, atoms: Atom[] = []
  for (let i = 0; i < molecules; i++) {
    const o = [i % side, Math.floor(i / side) % side, Math.floor(i / side / side)].map(k => (k + 0.5 + (next() - 0.5) * 0.35) * spacing) as [number, number, number]
    const turn = next() * Math.PI * 2, tip = Math.acos(next() * 2 - 1), axis = [Math.sin(tip) * Math.cos(turn), Math.sin(tip) * Math.sin(turn), Math.cos(tip)] as const
    const across = Math.abs(axis[2]) < 0.9 ? [axis[1], -axis[0], 0] : [0, axis[2], -axis[1]], length = Math.hypot(...across), half = 104.5 / 2 * Math.PI / 180
    atoms.push({ element: 'O', at: o })
    for (const sign of [-1, 1]) atoms.push({ element: 'H', at: o.map((value, k) => value + 0.96 * (axis[k]! * Math.cos(half) + sign * across[k]! / length * Math.sin(half))) as [number, number, number] })
  }
  return build(atoms, { vectors: [edge, 0, 0, 0, edge, 0, 0, 0, edge], origin: [0, 0, 0], periodic: [true, true, true] })
}
