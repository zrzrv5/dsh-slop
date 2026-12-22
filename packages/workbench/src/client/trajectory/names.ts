import type { FileEntry } from '@dsh-slop/workbench-contract'
import { baseName, joinPath, parentPath } from '../paths.ts'
import { isDirectory, isFile } from '../files-controller.ts'

/** `yes` opens the viewer. `maybe` opens as text and offers the viewer, because the name says too little. */
export function looksLikeStructure(path: string): 'yes' | 'maybe' | undefined {
  const name = baseName(path).replace(/\.gz$/iu, '')
  if (/^(?:POSCAR|CONTCAR|XDATCAR|OUTCAR)(?:$|[._-])/u.test(name) || /\.(?:poscar|vasp|xdatcar)$/iu.test(name)) return 'yes'
  if (/(?:^|\.)(?:dump|lammpstrj|lammpsdump|trj)(?:$|\.)/iu.test(name)) return 'yes'
  if (/^coord\.(?:npy|raw)$/u.test(name)) return 'yes'
  if (/^data\.|\.(?:data|lmp|lammps)$/iu.test(name) || /^(?:type|type_map|box|energy)\.raw$|^(?:box|energy)\.npy$/u.test(name)) return 'maybe'
  return undefined
}

/** False for files that are never text, so the editor is not offered. */
export const mayBeText = (path: string): boolean => !/\.(?:gz|npy)$/iu.test(path)

/** `entries` are what the folder holds. Until it has been listed, only its name can tell. */
export function folderMayHoldStructure(path: string, entries: readonly FileEntry[] | undefined): boolean {
  if (/^set\.[^/]+$/u.test(baseName(path))) return true
  if (entries === undefined) return false
  return entries.some(entry => isFile(entry) && entry.name === 'type.raw') || entries.filter(entry => isDirectory(entry) && /^\d{2,3}$/u.test(entry.name)).length > 1
}

const MAX_PARTS = 100
/** `Run.dump.gz` and `Run.part1.dump.gz` are parts of one run: their names differ only in a number. */
const series = (name: string): string => name.replaceAll(/[._-](?:part|restart|cont|run|r)?\d+(?=$|[._-])/giu, '')

/** The files beside this one that look like parts of the same run, this one included. */
export function partsOfRun(path: string, siblings: readonly FileEntry[] | undefined): readonly string[] {
  const name = baseName(path)
  if (siblings === undefined || looksLikeStructure(path) !== 'yes' || /^(?:POSCAR|CONTCAR|coord)/u.test(name)) return []
  const wanted = series(name), found = siblings.filter(entry => isFile(entry) && series(entry.name) === wanted && looksLikeStructure(entry.name) === 'yes')
  return found.length < 2 || found.length > MAX_PARTS ? [] : found.map(entry => joinPath(parentPath(path), entry.name))
}
