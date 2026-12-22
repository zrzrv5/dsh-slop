import { TrajectoryFormatError } from './errors.ts'
import type { StreamFormat } from './protocol.ts'
import { words } from './text.ts'

/** Enough text to recognise every supported format. */
export const DETECT_BYTES = 65_536

const SUPPORTED = 'a LAMMPS text dump or data file, a VASP POSCAR, CONTCAR, XDATCAR or OUTCAR, or the files of a DeePMD system'

/** Recognise a format from the first text of a file; its name only settles what the text leaves open. Undefined asks for more text. */
export function detectFormat(source: string, head: Buffer, complete: boolean): StreamFormat | undefined {
  const text = head.toString('latin1', 0, DETECT_BYTES), decided = complete || head.length >= DETECT_BYTES
  if (text.includes('\0')) throw new TrajectoryFormatError(source, `expected text, found binary data; supported are ${SUPPORTED}`)
  const cut = text.lastIndexOf('\n'), lines = (complete ? text : text.slice(0, cut + 1)).split(/\r?\n/u)
  if (/^\s*ITEM: /u.test(text)) return 'lammps-dump'
  if (/^ vasp\.\d/mu.test(text) || /^ POTCAR: /mu.test(text)) return 'vasp-outcar'
  const vasp = detectVasp(lines)
  if (vasp === 'more' && !decided) return undefined
  if (vasp === 'vasp-poscar' || vasp === 'vasp-xdatcar') return vasp
  if (lines.slice(1).some(line => /^\s*\d+\s+atoms\s*(?:#.*)?$/u.test(line))) return 'lammps-data'
  if (!decided) return undefined
  if (/OUTCAR/u.test(source)) return 'vasp-outcar'
  throw new TrajectoryFormatError(source, `unknown format; expected ${SUPPORTED}`)
}

function detectVasp(lines: readonly string[]): StreamFormat | 'more' | undefined {
  const numeric = (line: string | undefined, count: number): boolean => {
    const values = words(line ?? '').slice(0, count)
    return values.length === count && values.every(value => Number.isFinite(Number(value)))
  }
  // The last entry is the empty rest after the final newline.
  const known = lines.length - 1
  if (known >= 2 && !numeric(lines[1], 1)) return undefined
  for (const row of [2, 3, 4]) if (known > row && !numeric(lines[row], 3)) return undefined
  if (known < 5) return 'more'
  const counts = /^\s*\d/u.test(lines[5]!) ? 5 : 6
  if (known <= counts) return 'more'
  if (!/^\s*\d+(?:\s|$)/u.test(lines[counts]!)) return undefined
  const next = lines.slice(counts + 1, -1).find(line => line.trim() !== '')
  if (next === undefined) return 'more'
  return /^\s*(?:direct|cartesian)\s+configuration/iu.test(next) ? 'vasp-xdatcar' : /^\s*[sdck]/iu.test(next) ? 'vasp-poscar' : undefined
}
