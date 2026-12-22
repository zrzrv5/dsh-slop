/** Default element colours and covalent radii (Cordero et al., Dalton Trans. 2008, 2832). */
import type { Species, SpeciesStyle } from '@dsh-slop/workbench-contract'

const TABLE = `
H e9ecf1 .31|He c9eef0 .28|Li b48cf2 1.28|Be b9d64a .96|B f0b3a6 .84|C 5b616c .76|N 4f7cf0 .71|O ee5a4f .66|F 7fd6a4 .57|Ne a5dcea .58
Na 9a6cf0 1.66|Mg 7fc46a 1.41|Al 8fa6bd 1.21|Si d9b382 1.11|P f0953f 1.07|S ecc63d 1.05|Cl 43bf73 1.02|Ar 84cfdc 1.06
K 8a55d6 2.03|Ca 5fae5a 1.76|Sc cfd3da 1.7|Ti a9b0ba 1.6|V 9aa0ae 1.53|Cr 7f93c4 1.39|Mn 9c7ac7 1.39|Fe d9733c 1.32|Co e08aa0 1.26|Ni 5cc46f 1.24|Cu c98149 1.32|Zn 8088b8 1.22|Ga c29292 1.22|Ge 6f9696 1.2|As bd84de 1.19|Se f0a637 1.2|Br a8463b 1.2|Kr 62b8d0 1.16
Rb 7443b8 2.2|Sr 48b04a 1.95|Y 8fdede 1.9|Zr 93cfcf 1.75|Nb 77bcc4 1.64|Mo 5fadb0 1.54|Tc 489a9c 1.47|Ru 398a8f 1.46|Rh 2b7d8c 1.42|Pd 337a94 1.39|Ag bcc2cb 1.45|Cd e2cb86 1.44|In b57a77 1.42|Sn 6f8a90 1.39|Sb a266bd 1.39|Te d08a3c 1.38|I 9148b0 1.39|Xe 459cb6 1.4
Cs 64309c 2.44|Ba 3c9c46 2.15|La 72c3ea 2.07|Ce dedcb4 2.04|Pr cbe3b8 2.03|Nd b8e0bd 2.01|Pm a3dcc0 1.99|Sm 90dac2 1.98|Eu 6ed4be 1.98|Gd 58cfbb 1.96|Tb 47c9b4 1.94|Dy 39c2aa 1.92|Ho 30ba98 1.92|Er 2ab17d 1.89|Tm 27a665 1.9|Yb 249c50 1.87|Lu 219040 1.87|Hf 5bb6ec 1.75|Ta 5c9fee 1.7|W 3f8cc9 1.62|Re 3a78a8 1.51|Os 35639a 1.44|Ir 2f5a8a 1.41|Pt b9bbc8 1.36|Au e6bb35 1.36|Hg a7a9c0 1.32|Tl a5605a 1.45|Pb 5f636e 1.46|Bi 9a5aac 1.48|Po a8650f 1.4|At 7a5246 1.5|Rn 4b8494 1.5
Fr 4c1c78 2.6|Ra 2b7d32 2.21|Ac 6fabe6 2.15|Th 3fb8dd 2.06|Pa 3aa2e0 2|U 3f8fdf 1.96|Np 4080dc 1.9|Pu 4470d8 1.87|Am 5a60d2 1.8|Cm 7560cf 1.69`

const ELEMENTS = new Map(TABLE.trim().split(/[|\n]/).map(entry => {
  const [symbol, color, covalent] = entry.split(' ') as [string, string, string]
  return [symbol, { color: `#${color}`, covalent: Number(covalent) }] as const
}))

/** For types without an element name. */
const UNNAMED = ['#4f9bd9', '#e58a4e', '#58b27c', '#c871b8', '#c9b04a', '#7a7fd6', '#d2605f', '#55b8b4']

const NONMETALS = new Set('H He B C N O F Ne Si P S Cl Ar Ge As Se Br Kr Sb Te I Xe At Rn'.split(' '))
export const isMetal = ({ element }: Species): boolean => element !== undefined && ELEMENTS.has(element) && !NONMETALS.has(element)

/** Species whose element is unknown get a middling radius, so that common bonds still show. */
export const covalentRadius = ({ element }: Species): number => ELEMENTS.get(element ?? '')?.covalent ?? 1.1

/** Used for any species the style does not list. */
export function defaultSpeciesStyle(species: Species, index: number): SpeciesStyle {
  const known = ELEMENTS.get(species.element ?? '')
  return { color: known?.color ?? UNNAMED[index % UNNAMED.length]!, radius: Math.round((0.35 + 0.55 * covalentRadius(species)) * 100) / 100, visible: true }
}
