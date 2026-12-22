import { json } from '@codemirror/lang-json'
import { python } from '@codemirror/lang-python'
import { StreamLanguage, type StreamParser } from '@codemirror/language'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { yaml } from '@codemirror/legacy-modes/mode/yaml'
import type { Extension } from '@codemirror/state'

/** A LAMMPS input script: a command starts each line, `&` continues it. */
const lammps: StreamParser<{ command: boolean; quote: string | undefined }> = {
  name: 'lammps',
  startState: () => ({ command: true, quote: undefined }),
  token(stream, state) {
    if (state.quote !== undefined) {
      if (stream.skipTo(state.quote)) { stream.match(state.quote); state.quote = undefined } else stream.skipToEnd()
      return 'string'
    }
    if (stream.eatSpace()) return null
    if (stream.peek() === '#') { stream.skipToEnd(); return 'comment' }
    if (stream.match(/^&\s*$/u)) { state.command = false; return 'punctuation' }
    // A line that ends with `&` leaves this false for the next one.
    const command = stream.sol() || state.command
    state.command = false
    if (stream.eol()) return null
    const quote = stream.match(/^(?:"""|"|')/u) as RegExpMatchArray | null
    if (quote !== null) { state.quote = quote[0]; return 'string' }
    if (stream.match(/^\$(?:\{[^}]*\}|\([^)]*\)|\w)/u) || stream.match(/^[vcf]_[\w[\]]+/u)) return 'variableName.special'
    if (stream.match(/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?(?![\w/])/u)) return 'number'
    if (stream.match(/^[^\s"'$#&]+/u) === null) stream.next()
    return command ? 'keyword' : null
  },
  blankLine(state) { state.command = true },
  languageData: { commentTokens: { line: '#' } },
}

const SHELL = /(?:\.(?:sh|bash|zsh|ksh|slurm|sbatch|pbs|lsf|sge|sub|job|env)|^\.?(?:bashrc|bash_profile|profile|zshrc|zprofile|bash_aliases))$/iu
const LAMMPS = /(?:^in\.|\.(?:in|lmp|lammps)$)/iu

/** Highlighting by file name, or by the first line when the name says nothing. */
export function languageFor(path: string, text: string): Extension {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const interpreter = /^#!.*?\b(python|(?:ba|z|k|da)?sh)[\d.]*\b/u.exec(text.slice(0, 200))?.[1]
  if (/\.pyi?$/iu.test(name) || interpreter === 'python') return python()
  if (/\.(?:json|geojson|ipynb)$/iu.test(name)) return json()
  if (/\.ya?ml$/iu.test(name)) return StreamLanguage.define(yaml)
  if (SHELL.test(name) || interpreter !== undefined) return StreamLanguage.define(shell)
  if (LAMMPS.test(name)) return StreamLanguage.define(lammps)
  return []
}
