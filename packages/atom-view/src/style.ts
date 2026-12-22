import type { AtomViewStyle, SpeciesStyle, Topology } from '@dsh-slop/workbench-contract'
import { defaultSpeciesStyle } from './elements.ts'

export const DEFAULT_STYLE: AtomViewStyle = {
  representation: 'spheres', radiusScale: 1, species: [], showCell: true, showAxes: true, wrap: false, clip: null,
  quality: 'auto', background: null, theme: 'light', insets: { top: 0, right: 0, bottom: 0, left: 0 },
}

const HEX = /^#[0-9a-f]{6}$/i

/** @throws RangeError for a value that cannot be drawn. */
export function mergeStyle(style: AtomViewStyle, change: Partial<AtomViewStyle>): AtomViewStyle {
  const given = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined))
  const next: AtomViewStyle = { ...style, ...given }
  if (next.background !== null && !HEX.test(next.background)) throw new RangeError(`Background ${next.background} is not #rrggbb`)
  for (const { color, radius } of next.species) {
    if (!HEX.test(color)) throw new RangeError(`Species colour ${color} is not #rrggbb`)
    if (!(radius >= 0) || !Number.isFinite(radius)) throw new RangeError(`Species radius ${radius} is not a length`)
  }
  if (!(next.radiusScale >= 0) || !Number.isFinite(next.radiusScale)) throw new RangeError(`Radius scale ${next.radiusScale} is not a scale`)
  return next
}

/** The style's species, completed with element defaults where it lists fewer than the topology has. */
export const speciesStyles = (style: AtomViewStyle, topology: Topology | null): readonly SpeciesStyle[] =>
  topology === null ? style.species : topology.species.map((species, index) => style.species[index] ?? defaultSpeciesStyle(species, index))

export type Rgb = readonly [number, number, number]
export const rgb = (hex: string): Rgb => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number]

/** Colours that belong to the renderer rather than the data. */
export const THEMES = {
  light: { stage: '#f7f8fa', cell: '#5c6270', measure: '#1d1f24', ring: '#f59a00', ringEdge: '#2b2100', axes: ['#d8413f', '#2f9e68', '#3b78e0'] },
  dark: { stage: '#131417', cell: '#9aa0ae', measure: '#f2f2f5', ring: '#ffc53d', ringEdge: '#1a1400', axes: ['#ff6b68', '#55c993', '#6aa2ff'] },
} as const
