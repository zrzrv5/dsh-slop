/** Measurements of one frame, for a card or a text result. They carry no judgement: what is reasonable depends on the system. */
import type { Cell, Frame, Species, Topology } from '@dsh-slop/workbench-contract'
import { atomicMass } from './elements.ts'
import type { DecodePool } from './pool.ts'
import { SharedWork } from './tasks.ts'

export interface StructureSummary {
  readonly atomCount: number
  /** In the order of the topology's species. Two source types of one element stay separate. */
  readonly species: readonly (Species & { readonly count: number })[]
  readonly cell?: {
    /** a, b, c in the trajectory's length unit. */
    readonly lengths: readonly [number, number, number]
    /** Degrees: α between b and c, β between a and c, γ between a and b. Absent when a vector has no length. */
    readonly angles?: readonly [number, number, number]
    readonly volume: number
    readonly periodic: readonly [boolean, boolean, boolean]
  }
  /** g/cm³: the mass of all atoms over the cell volume. Present only when every atom's element is known, lengths are in Å and the cell has a volume. */
  readonly density?: number
  /** Absent for a single atom without periodic images. */
  readonly minimumDistance?: {
    readonly distance: number
    /** Zero-based indices in display order. When several pairs are equally close, one of them. */
    readonly atoms: readonly [number, number]
    /** Source ids of the same two atoms. */
    readonly ids: readonly [number, number]
    /** The closest neighbour is a periodic image of the atom itself; `atoms` then names one atom twice. */
    readonly ownImage: boolean
  }
}

export type SummarizeStructure = (topology: Topology, frame: Frame, options?: {
  /** `TrajectoryHeader.lengthUnit`. With `unknown` there is no density. */
  readonly lengthUnit?: 'angstrom' | 'unknown'
  readonly signal?: AbortSignal
}) => Promise<StructureSummary>

/** g/cm³ of one atomic mass unit per Å³. */
const DENSITY_UNIT = 1.6605390666

const running = new SharedWork<symbol, StructureSummary>()

export async function summarize(pool: DecodePool, shared: Topology, frame: Frame, { lengthUnit = 'angstrom', signal }: NonNullable<Parameters<SummarizeStructure>[2]> = {}): Promise<StructureSummary> {
  const { atomCount, species, types, ids } = frame.topology ?? shared, { positions, cell } = frame
  if (positions.length !== atomCount * 3 || types.length !== atomCount) throw new RangeError(`Expected coordinates and types of ${atomCount} atoms, found ${positions.length} numbers and ${types.length} types`)
  const counts = species.map(() => 0)
  for (const type of types) counts[type]!++
  const measured = cell === undefined ? undefined : measure(cell)
  const mass = counts.reduce((sum, count, type) => count === 0 ? sum : sum + count * (atomicMass(species[type]!.element ?? '') ?? Number.NaN), 0)
  const density = measured === undefined || measured.volume === 0 || lengthUnit === 'unknown' ? Number.NaN : mass / measured.volume * DENSITY_UNIT
  return running.run(Symbol('summary'), signal, async abandoned => {
    const pair = await pool.closest({ kind: 'closest', positions, ...(cell === undefined ? {} : { cell }) }, abandoned)
    const id = (index: number): number => ids?.[index] ?? index + 1
    return {
      atomCount, species: species.map((entry, type) => ({ ...entry, count: counts[type]! })),
      ...(measured === undefined ? {} : { cell: measured }), ...(Number.isNaN(density) ? {} : { density }),
      ...(pair === undefined ? {} : { minimumDistance: { ...pair, ids: [id(pair.atoms[0]), id(pair.atoms[1])] as const, ownImage: pair.atoms[0] === pair.atoms[1] } }),
    }
  })
}

function measure({ vectors: [ax, ay, az, bx, by, bz, cx, cy, cz], periodic }: Cell): NonNullable<StructureSummary['cell']> {
  const lengths = [Math.hypot(ax, ay, az), Math.hypot(bx, by, bz), Math.hypot(cx, cy, cz)] as const, [a, b, c] = lengths
  const degrees = (cosine: number): number => Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI
  const volume = Math.abs(ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx))
  if (a === 0 || b === 0 || c === 0) return { lengths, volume, periodic }
  return { lengths, angles: [degrees((bx * cx + by * cy + bz * cz) / b / c), degrees((ax * cx + ay * cy + az * cz) / a / c), degrees((ax * bx + ay * by + az * bz) / a / b)], volume, periodic }
}
