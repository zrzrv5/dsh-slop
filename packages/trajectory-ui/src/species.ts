import type { Species, SpeciesStyle, Topology } from '@dsh-slop/workbench-contract'

/** Colour, and covalent radius in Å (Cordero et al., 2008). */
const ELEMENTS: Readonly<Record<string, readonly [string, number]>> = {
  H: ['#e6e8ec', 0.31], He: ['#bfe8ea', 0.28], Li: ['#b48bea', 1.28], Be: ['#a8d94a', 0.96], B: ['#f0a693', 0.84], C: ['#7b828d', 0.76],
  N: ['#5b7cf0', 0.71], O: ['#ee5a4f', 0.66], F: ['#8fd860', 0.57], Ne: ['#a5dcef', 0.58], Na: ['#9a6fe0', 1.66], Mg: ['#6fc24a', 1.41],
  Al: ['#8fa3bf', 1.21], Si: ['#d9b48c', 1.11], P: ['#f59a5c', 1.07], S: ['#efc04a', 1.05], Cl: ['#3dbb70', 1.02], Ar: ['#7fcbdc', 1.06],
  K: ['#8a55d0', 2.03], Ca: ['#58b368', 1.76], Sc: ['#c9ced6', 1.7], Ti: ['#a9b1bd', 1.6], V: ['#93a0b8', 1.53], Cr: ['#7f93c4', 1.39],
  Mn: ['#a583c4', 1.5], Fe: ['#d9763f', 1.42], Co: ['#dc8aa0', 1.38], Ni: ['#5cbf7a', 1.24], Cu: ['#cc8242', 1.32], Zn: ['#8088b4', 1.22],
  Ga: ['#c49391', 1.22], Ge: ['#6f9e9c', 1.2], As: ['#bd80e3', 1.19], Se: ['#f0a030', 1.2], Br: ['#a8452f', 1.2], Kr: ['#6bb8cf', 1.16],
  Rb: ['#7846b8', 2.2], Sr: ['#3fae52', 1.95], Y: ['#7fd0cf', 1.9], Zr: ['#86c7c9', 1.75], Nb: ['#74b3c0', 1.64], Mo: ['#58a8ab', 1.54],
  Ru: ['#3e9198', 1.46], Rh: ['#2f8795', 1.42], Pd: ['#3f7f92', 1.39], Ag: ['#b9c0ca', 1.45], Cd: ['#e8cf86', 1.44], In: ['#b1827f', 1.42],
  Sn: ['#6f8b8c', 1.39], Sb: ['#a56fb8', 1.39], Te: ['#cf7f2f', 1.38], I: ['#9340a8', 1.39], Xe: ['#5aa3bd', 1.4], Cs: ['#6a35a3', 2.44],
  Ba: ['#2f9a3f', 2.15], La: ['#6fbfe0', 2.07], Ce: ['#d8d29a', 2.04], Hf: ['#5fb0e0', 1.75], Ta: ['#5f9fe8', 1.7], W: ['#4a90cf', 1.62],
  Ir: ['#3a6f9c', 1.41], Pt: ['#b5b9c8', 1.36], Au: ['#e8b93a', 1.36], Hg: ['#aab0c4', 1.32], Pb: ['#626a76', 1.46], Bi: ['#a05ab4', 1.48],
}

/** For types without an element. Ordered so neighbours differ in hue and lightness. */
const TYPES = ['#6aa2ff', '#f59a5c', '#49c089', '#e26e9f', '#efc04a', '#808df5', '#55c9c2', '#c79a6a', '#9c82cc', '#7cb446', '#4fb3d1', '#d9635b', '#9aa4b4', '#b48bea']

/** Drawn a little smaller than the covalent radius, so neighbours in a crystal stay apart. */
const DRAWN = 0.8

export function defaultSpeciesStyle(species: Species, index: number): SpeciesStyle {
  const known = ELEMENTS[species.element ?? species.label]
  return known === undefined
    ? { color: TYPES[index % TYPES.length]!, radius: 1.1 * DRAWN, visible: true }
    : { color: known[0], radius: known[1] * DRAWN, visible: true }
}

/** What a person changed, by species label, so it survives frames whose species order differs. */
export interface SpeciesOverrides {
  readonly colors: Readonly<Record<string, string>>
  readonly hidden: readonly string[]
}

export function speciesStyles(topology: Topology, overrides: SpeciesOverrides): SpeciesStyle[] {
  return topology.species.map((species, index) => {
    const style = defaultSpeciesStyle(species, index)
    return { ...style, color: overrides.colors[species.label] ?? style.color, visible: !overrides.hidden.includes(species.label) }
  })
}

export function speciesCounts(topology: Topology): number[] {
  const counts = topology.species.map(() => 0)
  for (const type of topology.types) if (type < counts.length) counts[type] = counts[type]! + 1
  return counts
}

export const atomId = (topology: Topology, atom: number): number => topology.ids?.[atom] ?? atom + 1

export function atomWithId(topology: Topology, id: number): number | undefined {
  const index = topology.ids === undefined ? id - 1 : topology.ids.indexOf(id)
  return Number.isInteger(index) && index >= 0 && index < topology.atomCount ? index : undefined
}
