import { availableParallelism } from 'node:os'
import type { ByteSource, Frame, OpenTrajectory } from '@dsh-slop/workbench-contract'
import { isElement } from './elements.ts'
import { TrajectoryFormatError } from './errors.ts'
import { deepmdAtoms, type DeepmdParts } from './formats/deepmd.ts'
import { NpyReader, type NpySet } from './npy-reader.ts'
import { DecodePool } from './pool.ts'
import { closeAll, type BaseReader, type Resources } from './reader.ts'
import { StreamReader } from './stream-reader.ts'
import { summarize, type SummarizeStructure } from './summary.ts'
import { ByteCache } from './tasks.ts'

export interface TrajectoryLimits {
  /** Source bytes, still compressed, kept so that a seek does not read them again. */
  readonly sourceCacheBytes?: number
  readonly frameCacheBytes?: number
  /** gzip checkpoints per trajectory, at 32 KiB each. Long files get wider spacing instead of more checkpoints. */
  readonly checkpoints?: number
  /** Threads that decode frames. Indexing uses one more per trajectory while it runs. */
  readonly decodeThreads?: number
}

export interface TrajectoryOpener {
  readonly open: OpenTrajectory
  readonly summarizeStructure: SummarizeStructure
  /** Stop idle threads. Readers must be closed first. */
  close(): Promise<void>
}

/** An opener with its own limits, shared by all trajectories it opens. */
export function createTrajectoryOpener(limits: TrajectoryLimits = {}): TrajectoryOpener {
  let count = 0
  const pool = new DecodePool(limits.decodeThreads ?? Math.min(4, Math.max(1, availableParallelism() - 2)))
  const resources: Resources = {
    pool,
    blocks: new ByteCache<Uint8Array>(limits.sourceCacheBytes ?? 256 << 20),
    frames: new ByteCache<Frame>(limits.frameCacheBytes ?? 256 << 20),
    checkpoints: limits.checkpoints ?? 1024,
    nextId: () => String(++count),
  }
  return {
    summarizeStructure: (topology, frame, options) => summarize(pool, topology, frame, options),
    close: () => pool.close(),
    async open(sources, options = {}) {
      try {
        options.signal?.throwIfAborted()
        const reader = await openSources(sources, options, resources)
        reader.owned = sources
        return reader
      } catch (error) {
        await closeAll(sources)
        throw error
      }
    },
  }
}

type Options = NonNullable<Parameters<OpenTrajectory>[1]>

async function openSources(sources: readonly ByteSource[], options: Options, resources: Resources): Promise<BaseReader> {
  if (sources.length === 0) throw new RangeError('A trajectory needs at least one source')
  const { format, elements, signal } = options
  const unknown = elements?.find(symbol => !isElement(symbol))
  if (unknown !== undefined) throw new RangeError(`${JSON.stringify(unknown)} is not an element symbol`)
  const system = format === undefined || format.startsWith('deepmd') ? findDeepmd(sources, format) : undefined
  if (system === undefined) {
    return StreamReader.open(sources, { ...(format === undefined ? {} : { format: format as Exclude<typeof format, 'deepmd-npy'> }), ...(elements === undefined ? {} : { elements }) }, resources, signal)
  }

  const read = async (source: ByteSource | undefined): Promise<Uint8Array | undefined> => source?.read(0, source.size, signal)
  const [types, typeMap] = await Promise.all([read(system.types), read(system.typeMap)])
  const names = { types: system.types.name, typeMap: system.typeMap?.name ?? 'type_map.raw', box: system.box?.name ?? 'box.raw', energy: system.energy?.name ?? 'energy.raw' }
  const known = { types: types!, names, ...(typeMap === undefined ? {} : { typeMap }) }
  if (system.sets !== undefined) return NpyReader.open(system.sets, deepmdAtoms(known, elements), system.periodic, resources, signal)
  const [box, energy] = await Promise.all([read(system.box), read(system.energy)])
  const parts: DeepmdParts = { ...known, ...(box === undefined ? {} : { box }), ...(energy === undefined ? {} : { energy }) }
  return StreamReader.open([system.coord], { format: 'deepmd-raw', deepmd: parts, ...(elements === undefined ? {} : { elements }) }, resources, signal)
}

interface DeepmdSystem {
  readonly types: ByteSource
  readonly typeMap: ByteSource | undefined
  readonly periodic: boolean
  readonly box: ByteSource | undefined
  readonly energy: ByteSource | undefined
  readonly coord: ByteSource
  /** Present for `deepmd/npy`. */
  readonly sets?: readonly NpySet[]
}

/** Find the parts of one DeePMD system among the source names. Undefined when the sources are something else. */
function findDeepmd(sources: readonly ByteSource[], format: Options['format']): DeepmdSystem | undefined {
  const files = sources.map(source => {
    const path = source.name.replaceAll('\\', '/'), slash = path.lastIndexOf('/')
    return { source, folder: path.slice(0, slash + 1), file: path.slice(slash + 1) }
  })
  if (format === undefined && !files.some(({ file }) => file === 'type.raw' || file === 'coord.npy' || file === 'coord.raw')) return undefined
  const roots = files.filter(({ file }) => file === 'type.raw')
  const all = sources.map(({ name }) => name).join(', ')
  if (roots.length !== 1) throw new TrajectoryFormatError(all.length > 200 ? `${all.slice(0, 200)}…` : all, `expected the files of one DeePMD system with one type.raw, found ${roots.length}`)
  const [{ source: types, folder: root }] = roots as [typeof files[number]]
  const at = (folder: string, name: string): ByteSource | undefined => files.find(({ folder: other, file }) => other === folder && file === name)?.source
  const periodic = at(root, 'nopbc') === undefined
  const system = { types, typeMap: at(root, 'type_map.raw'), periodic, energy: at(root, 'energy.raw'), box: periodic ? at(root, 'box.raw') : undefined }

  const coords = files.filter(({ folder, file }) => file === 'coord.npy' && folder.startsWith(root) && /^set\.[^/]*\/$/u.test(folder.slice(root.length)))
    .sort((a, b) => a.folder < b.folder ? -1 : 1)
  const [first] = coords
  if (first !== undefined && format !== 'deepmd-raw') {
    const mixed = files.find(({ file }) => file === 'real_atom_types.npy')
    if (mixed !== undefined) throw new TrajectoryFormatError(mixed.source.name, 'the DeePMD mixed-type format is not supported')
    return {
      ...system, coord: first.source,
      sets: coords.map(({ source: coord, folder }): NpySet => {
        const box = at(folder, 'box.npy'), energy = at(folder, 'energy.npy')
        return { coord, ...(box === undefined ? {} : { box }), ...(energy === undefined ? {} : { energy }) }
      }),
    }
  }
  const coord = at(root, 'coord.raw')
  if (coord === undefined || format === 'deepmd-npy') throw new TrajectoryFormatError(types.name, `expected ${format === 'deepmd-raw' ? 'coord.raw' : format === 'deepmd-npy' ? 'set.*/coord.npy' : 'set.*/coord.npy or coord.raw'} next to it`)
  if (periodic && system.box === undefined) throw new TrajectoryFormatError(coord.name, 'expected box.raw next to it, or a file named "nopbc" for a system without a cell')
  return { ...system, coord }
}
