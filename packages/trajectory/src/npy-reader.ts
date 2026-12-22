/** DeePMD `deepmd/npy`: every frame has a fixed offset, so nothing needs to be scanned. */
import type { ByteSource, Frame, TrajectoryHeader } from '@dsh-slop/workbench-contract'
import { TrajectoryFormatError } from './errors.ts'
import { boxCell } from './formats/deepmd.ts'
import { NPY_HEADER, npyValues, readNpyHeader, type NpyArray } from './formats/npy.ts'
import { publicTopology, shareAtoms, type AtomList } from './frame.ts'
import { BaseReader, type Resources } from './reader.ts'
import { SourceCache } from './source-cache.ts'

export interface NpySet { readonly coord: ByteSource; readonly box?: ByteSource; readonly energy?: ByteSource }

interface OpenSet {
  readonly source: ByteSource
  readonly cache: SourceCache
  readonly array: NpyArray
  readonly start: number
  readonly boxes?: ArrayLike<number>
  readonly energies?: ArrayLike<number>
}

export class NpyReader extends BaseReader {
  readonly header: TrajectoryHeader
  private readonly sets: OpenSet[] = []
  private readonly atoms: AtomList

  static async open(sets: readonly NpySet[], atoms: AtomList, periodic: boolean, resources: Resources, signal: AbortSignal | undefined): Promise<NpyReader> {
    const reader = new NpyReader(sets, atoms, resources)
    try {
      for (const set of await Promise.all(sets.map(set => openSet(set, atoms.types.length, periodic, signal)))) reader.add(set, sets.length)
      if (reader.indexed === 0) throw new TrajectoryFormatError(sets.map(({ coord }) => coord.name).join(', '), 'expected at least one frame, found none')
      reader.complete = true
      await reader.frame(0, signal)
      return reader
    } catch (error) {
      await reader.close()
      throw error
    }
  }

  private constructor(sets: readonly NpySet[], atoms: AtomList, resources: Resources) {
    super(resources)
    this.atoms = shareAtoms(atoms)
    this.header = { format: 'deepmd-npy', sources: sets.map(({ coord }) => coord.name), topology: publicTopology(atoms), lengthUnit: 'angstrom' }
    this.bytesTotal = this.bytesRead = sets.reduce((sum, { coord }) => sum + coord.size, 0)
    if (atoms.species.some(({ element }) => element === undefined)) this.notices.push({ code: 'assumed-elements', source: sets[0]!.coord.name })
  }

  private add(set: Awaited<ReturnType<typeof openSet>>, total: number): void {
    if (this.sets.length > 0) this.sourceStarts.push(this.indexed)
    const { source, frames, ...rest } = set
    this.sets.push({ ...rest, source, start: this.indexed, cache: new SourceCache(source, this.resources.blocks, `${this.id}/${total}-${this.sets.length}/`) })
    if (frames < set.array.shape[0]!) this.notices.push({ code: 'truncated', source: source.name })
    this.indexed += frames
  }

  protected estimate(): undefined { return undefined }

  protected async load(index: number, signal: AbortSignal): Promise<Omit<Frame, 'index'>> {
    const { source, cache, array, start, boxes, energies } = this.sets.findLast(set => set.start <= index)!
    const row = index - start, size = this.atoms.types.length * 3 * array.itemSize, from = array.data + row * size
    const bytes = await cache.read(from, from + size, signal)
    return this.resources.pool.decode({
      kind: 'decode', source: source.name, bytes, from, start: from, end: from + size, base: this.atoms,
      codec: {
        kind: 'npy', itemSize: array.itemSize, facts: {
          atoms: this.atoms,
          ...(boxes === undefined ? {} : { cell: boxCell(Array.from({ length: 9 }, (_, i) => boxes[row * 9 + i]!)) }),
          ...(energies === undefined ? {} : { scalars: { energy: energies[row]! } }),
        },
      },
    }, signal)
  }

  protected async release(): Promise<void> { for (const { cache } of this.sets) cache.close() }
}

async function openSet({ coord, box, energy }: NpySet, atoms: number, periodic: boolean, signal: AbortSignal | undefined) {
  const array = readNpyHeader(coord.name, await coord.read(0, Math.min(coord.size, NPY_HEADER), signal))
  const [count = 0, ...rest] = array.shape, width = rest.reduce((product, size) => product * size, 1)
  if (rest.length === 0 || width !== atoms * 3) {
    throw new TrajectoryFormatError(coord.name, `expected shape (frames, ${atoms * 3}) for the ${atoms} atoms in type.raw, found (${array.shape.join(', ')})`)
  }
  if (periodic && box === undefined) throw new TrajectoryFormatError(coord.name, 'expected box.npy in the same set, or a file named "nopbc" for a system without a cell')
  const [boxes, energies] = await Promise.all([
    periodic ? readSmall(box!, count, 9, signal) : undefined,
    energy === undefined ? undefined : readSmall(energy, count, 1, signal),
  ])
  // A run that was killed while writing leaves a header that promises more than the file holds.
  const frames = Math.min(count, Math.floor((coord.size - array.data) / (width * array.itemSize)))
  return { source: coord, array, frames, ...(boxes === undefined ? {} : { boxes }), ...(energies === undefined ? {} : { energies }) }
}

/** A per-frame array that is small enough to keep. */
async function readSmall(source: ByteSource, frames: number, width: number, signal: AbortSignal | undefined): Promise<ArrayLike<number>> {
  const bytes = await source.read(0, source.size, signal), { shape, itemSize, data } = readNpyHeader(source.name, bytes)
  if (shape[0] !== frames || shape.slice(1).reduce((product, size) => product * size, 1) !== width) {
    throw new TrajectoryFormatError(source.name, `expected ${width} ${width === 1 ? 'value' : 'values'} for each of ${frames} frames, found shape (${shape.join(', ')})`)
  }
  const values = npyValues(bytes.subarray(data, data + frames * width * itemSize), itemSize)
  if (values.length < frames * width) throw new TrajectoryFormatError(source.name, `expected ${frames * width} values, found ${values.length}`)
  return values
}
