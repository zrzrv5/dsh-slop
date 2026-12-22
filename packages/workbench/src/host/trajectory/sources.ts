/** Which files make up the trajectory that a path stands for. */
import { gunzipSync, constants } from 'node:zlib'
import { MachineIoError, type FileEntry } from '@dsh-slop/workbench-contract'
import type { FileSnapshot } from '../../protocol.ts'
import { IdleSource, type FileAccess } from './idle-source.ts'
import type { PlaceFiles } from './place.ts'

export interface TrajectoryTarget {
  /** One file, a DeePMD system, or a folder with numbered NEB images. */
  readonly path: string
  /** Further files of the same run. Their order does not matter. */
  readonly parts?: readonly string[]
}

const MAX_FILES = 3_000
const PARALLEL = 8
const HEAD_BYTES = 64 * 1024

const DEEPMD_FILE = /^(?:type|type_map|coord|box|energy)\.raw$|^nopbc$/u
const DEEPMD_SET_FILE = /^(?:coord|box|energy)\.npy$/u
const SET = /^set\.[^/]+$/u
/** NEB images are 00, 01, … as VASP and its scripts number them. */
const IMAGE = /^\d{2,3}$/u

const join = (folder: string, name: string): string => folder === '/' ? `/${name}` : `${folder}/${name}`
const parent = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'
const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const holds = (entry: FileEntry, kind: 'file' | 'directory'): boolean => (entry.kind === 'symlink' ? entry.target : entry.kind) === kind

interface Named { readonly path: string; readonly name: string }

/** The sources of a trajectory, in order. Nothing stays open when this fails. */
export async function trajectorySources(files: PlaceFiles, target: TrajectoryTarget, signal: AbortSignal): Promise<readonly IdleSource[]> {
  const { path } = target
  const access = (path: string): FileAccess => ({ open: async signal => await files.open(path, signal), peek: async signal => await files.peek(path, signal) })
  const open = async ({ path, name }: Named): Promise<IdleSource> => {
    const opened = await files.open(path, signal)
    return new IdleSource(name, { size: opened.size, version: opened.version }, access(path), opened)
  }
  // Many small files: a session is needed only when their bytes are.
  const describe = async ({ path, name }: Named): Promise<IdleSource> => {
    const { size, version } = await files.stat(path, signal)
    return new IdleSource(name, { size, version }, access(path))
  }

  if (target.parts !== undefined && target.parts.length > 0) {
    const parts = await inParallel([...new Set([path, ...target.parts])], async path => await open({ path, name: base(path) }))
    return await inRunOrder(parts, signal)
  }
  const system = deepmdFolder(path)
  if (system !== undefined) return await inParallel(await deepmdFiles(files, system, signal), describe)
  try { return [await open({ path, name: base(path) })] } catch (error) {
    if ((error as { readonly code?: unknown }).code !== 'not-a-file') throw error
  }
  return await inParallel(await folderFiles(files, path, signal), describe)
}

/** The system folder when `path` is one of a DeePMD system's own files. */
function deepmdFolder(path: string): string | undefined {
  const folder = parent(path)
  if (DEEPMD_FILE.test(base(path))) return folder
  return DEEPMD_SET_FILE.test(base(path)) && SET.test(base(folder)) ? parent(folder) : undefined
}

async function folderFiles(files: PlaceFiles, folder: string, signal: AbortSignal): Promise<readonly Named[]> {
  if (SET.test(base(folder))) return await deepmdFiles(files, parent(folder), signal)
  const entries = await listAll(files, folder, signal)
  if (entries.some(({ name }) => name === 'type.raw')) return await deepmdFiles(files, folder, signal, entries)
  const images = entries.filter(entry => holds(entry, 'directory') && IMAGE.test(entry.name)).map(({ name }) => name).sort((a, b) => Number(a) - Number(b))
  const found = images.length < 2 ? [] : await inParallel(images, async image => {
    const inside = new Map((await listAll(files, join(folder, image), signal)).filter(entry => holds(entry, 'file') && entry.size > 0).map(entry => [entry.name, entry]))
    // CONTCAR holds the relaxed image once the run has written it. End points usually have only POSCAR.
    const name = ['CONTCAR', 'CONTCAR.gz', 'POSCAR', 'POSCAR.gz'].find(name => inside.has(name))
    return name === undefined ? undefined : { path: join(join(folder, image), name), name: `${image}/${name}` }
  })
  const paths = found.filter(image => image !== undefined)
  if (paths.length < 2) throw new MachineIoError('unsupported', 'This folder is neither a DeePMD system (type.raw) nor a set of numbered NEB images (00/POSCAR, 01/POSCAR, …). Choose one file.')
  return paths
}

async function deepmdFiles(files: PlaceFiles, system: string, signal: AbortSignal, listed?: readonly FileEntry[]): Promise<readonly Named[]> {
  const entries = listed ?? await listAll(files, system, signal), label = base(system)
  const named = (folder: string, prefix: string, name: string): Named => ({ path: join(folder, name), name: `${label}/${prefix}${name}` })
  const own = entries.filter(entry => holds(entry, 'file') && DEEPMD_FILE.test(entry.name)).map(({ name }) => named(system, '', name))
  const sets = await inParallel(entries.filter(entry => holds(entry, 'directory') && SET.test(entry.name)), async ({ name: set }) => {
    const folder = join(system, set)
    return (await listAll(files, folder, signal)).filter(entry => holds(entry, 'file') && (DEEPMD_SET_FILE.test(entry.name) || entry.name === 'real_atom_types.npy')).map(({ name }) => named(folder, `${set}/`, name))
  })
  const all = [...own, ...sets.flat()]
  if (!all.some(({ path }) => base(path) === 'type.raw')) throw new MachineIoError('unsupported', 'A DeePMD system needs a type.raw file in its folder.')
  if (all.length > MAX_FILES) throw new MachineIoError('too-large', `This DeePMD system has ${all.length} files; the limit is ${MAX_FILES}.`)
  return all
}

async function listAll(files: PlaceFiles, path: string, signal: AbortSignal): Promise<readonly FileEntry[]> {
  const entries: FileEntry[] = []
  for (let cursor: string | undefined; ;) {
    const page = await files.list(path, { limit: 5_000, signal, ...(cursor === undefined ? {} : { cursor }) })
    entries.push(...page.entries)
    cursor = page.nextCursor
    if (cursor === undefined || entries.length >= 20_000) return entries
  }
}

/** Restart parts by their first step, or by number in the name when the files do not say one. */
async function inRunOrder(sources: readonly IdleSource[], signal: AbortSignal): Promise<readonly IdleSource[]> {
  try {
    const steps = new Map(await Promise.all(sources.map(async source => [source, firstStep(await source.read(0, HEAD_BYTES, signal))] as const)))
    const known = [...steps.values()].every(step => step !== undefined)
    const names = new Intl.Collator('en', { numeric: true })
    return [...sources].sort((a, b) => (known ? steps.get(a)! - steps.get(b)! : 0) || names.compare(a.name, b.name))
  } catch (error) {
    await Promise.all(sources.map(async source => { await source.close() }))
    throw error
  }
}

export function firstStep(head: Uint8Array): number | undefined {
  let bytes = head
  if (head[0] === 0x1f && head[1] === 0x8b) {
    // Only the start is here, so the missing end is not an error.
    try { bytes = gunzipSync(head, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: 64 << 20 }) } catch { return undefined }
  }
  const match = /^ITEM: TIMESTEP\s+(\d+)/mu.exec(new TextDecoder().decode(bytes.subarray(0, 4096)))
  return match === null ? undefined : Number(match[1])
}

/** Keeps the order. When one fails, sources that others opened are closed. */
async function inParallel<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0, failure: { readonly error: unknown } | undefined
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length && failure === undefined) {
      const index = next++
      try { results[index] = await run(items[index]!) } catch (error) { failure ??= { error } }
    }
  }))
  if (failure === undefined) return results
  await Promise.all(results.map(async result => { if (result instanceof IdleSource) await result.close() }))
  throw failure.error
}

/** The same files as they were at an earlier snapshot. When one of them was replaced, all are closed. */
export async function sourcesAt(sources: readonly IdleSource[], known: readonly FileSnapshot[]): Promise<readonly IdleSource[]> {
  try {
    if (sources.length !== known.length) throw new MachineIoError('stale-version', 'The files of this trajectory changed after it was opened.')
    return await inParallel(sources.map((source, index) => ({ source, known: known[index]! })), async ({ source, known }) => await source.at(known))
  } catch (error) {
    await Promise.all(sources.map(async source => { await source.close() }))
    throw error
  }
}
