import { MachineIoError, type FileStat, type FileVersion, type MachineFiles, type MachineTerminal, type MachineTerminals, type TextFile } from '@dsh-slop/workbench-contract'

export const version = (value: string): FileVersion => value as FileVersion

/** Files of one Machine, held in memory. Each write makes a new version. */
export class MemoryFiles {
  readonly texts = new Map<string, TextFile>()
  /** Sources that hold a session now, and how often one was opened. */
  held = 0
  opened = 0
  /** Runs before each byte chunk is delivered. */
  beforeRead: () => Promise<void> | void = () => undefined
  failure: MachineIoError | undefined
  /** Attributes that were asked for by a check that repeats. */
  peeked = 0
  private writes = 0

  put(path: string, text: string, eol: TextFile['eol'] = '\n'): void {
    this.texts.set(path, { text, encoding: 'utf-8', eol, version: version(`v${++this.writes}`) })
  }

  /** What a running job does. */
  append(path: string, text: string): void { this.put(path, this.texts.get(path)!.text + text) }

  stat(path: string): FileStat {
    const file = this.texts.get(path)
    if (file === undefined) throw new MachineIoError('not-found', 'Gone')
    return { path, name: path.slice(path.lastIndexOf('/') + 1), kind: 'file', size: file.text.length, modifiedAt: 0, mode: 0o644, version: file.version }
  }

  readonly api: MachineFiles = {
    home: async () => '/home/ada',
    list: async ({ path }) => { this.check(); return { path, entries: this.children(path) } },
    stat: async ({ path }, _signal, { brief = false } = {}) => { this.check(); if (brief) this.peeked++; return this.stat(path) },
    readText: async ({ path }) => { this.check(); this.stat(path); return this.texts.get(path)! },
    writeText: async ({ path }, file, expected) => {
      this.check()
      if ((this.texts.get(path)?.version ?? null) !== expected) throw new MachineIoError(expected === null ? 'already-exists' : 'stale-version', 'Changed')
      this.put(path, file.text, file.eol)
      return this.stat(path)
    },
    createDirectory: async () => { this.check() },
    rename: async () => { this.check() },
    remove: async ({ path }) => { this.check(); this.texts.delete(path) },
    open: async ({ path }) => {
      this.check()
      if (this.children(path).length > 0) throw new MachineIoError('not-a-file', 'A folder')
      const { name, version } = this.stat(path), bytes = Buffer.from(this.texts.get(path)!.text, 'latin1')
      const take = async (start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> => {
        await this.beforeRead()
        signal?.throwIfAborted()
        this.check()
        return Uint8Array.from(bytes.subarray(start, end))
      }
      let open = true
      this.held++
      this.opened++
      return {
        name, size: bytes.length, version,
        read: async (offset, length, signal) => await take(offset, offset + length, signal),
        async* stream({ start = 0, end = bytes.length, signal } = {}) { for (let at = start; at < end; at += 65_536) yield await take(at, Math.min(end, at + 65_536), signal) },
        close: async () => { if (open) this.held--; open = false },
      }
    },
  }

  private children(folder: string): FileStat[] {
    const folders = new Map<string, FileStat>()
    const files: FileStat[] = []
    for (const path of this.texts.keys()) {
      if (!path.startsWith(`${folder}/`)) continue
      const [name, ...deeper] = path.slice(folder.length + 1).split('/')
      if (deeper.length === 0) files.push(this.stat(path))
      else folders.set(name!, { ...this.stat(path), path: `${folder}/${name}`, name: name!, kind: 'directory' })
    }
    return [...folders.values(), ...files]
  }

  private check(): void { if (this.failure !== undefined) throw this.failure }
}

/** A shell that echoes. `lose` breaks its connection. */
export class EchoTerminals implements MachineTerminals {
  readonly requests: { readonly machineId: string; readonly cwd?: string; readonly cols: number; readonly rows: number }[] = []
  readonly shells: { readonly terminal: MachineTerminal; readonly sizes: string[]; end(exitCode: number): void; lose(): void; closed: boolean }[] = []
  failure: MachineIoError | undefined

  async open(request: Parameters<MachineTerminals['open']>[0]): Promise<MachineTerminal> {
    this.requests.push(request)
    if (this.failure !== undefined) throw this.failure
    const queue: Uint8Array[] = []
    let wake: () => void = () => undefined
    let over = false
    const outcome = Promise.withResolvers<{ exitCode: number | null }>()
    const finish = (settle: () => void): void => { over = true; settle(); wake() }
    outcome.promise.catch(() => undefined)
    const sizes: string[] = []
    const shell = {
      sizes, closed: false,
      end: (exitCode: number) => { finish(() => { outcome.resolve({ exitCode }) }) },
      lose: () => { finish(() => { outcome.reject(new MachineIoError('transport', 'Lost')) }) },
      terminal: {
        id: `t${this.shells.length}`,
        output: (async function * () {
          for (;;) {
            const next = queue.shift()
            if (next !== undefined) yield next
            else if (over) return
            else await new Promise<void>(resolve => { wake = resolve })
          }
        })(),
        done: outcome.promise,
        write: async (data: Uint8Array) => { queue.push(data); wake() },
        resize: async (cols: number, rows: number) => { sizes.push(`${cols}x${rows}`) },
        close: async () => { shell.closed = true; finish(() => { outcome.resolve({ exitCode: null }) }) },
      },
    }
    this.shells.push(shell)
    return shell.terminal
  }
}

/** A LAMMPS dump of `atoms` atoms on a line, one frame per step. */
export function dump(steps: readonly number[], atoms = 2, element = ''): string {
  return steps.map(step => `ITEM: TIMESTEP\n${step}\nITEM: NUMBER OF ATOMS\n${atoms}\nITEM: BOX BOUNDS pp pp pp\n0 10\n0 10\n0 10\nITEM: ATOMS id type${element === '' ? '' : ' element'} x y z\n${
    Array.from({ length: atoms }, (_, i) => `${i + 1} 1${element === '' ? '' : ` ${element}`} ${(i * 2 + step / 1000) % 10} 0 ${i >> 2}`).join('\n')}\n`).join('')
}

export const poscar = (x: number): string => `Image\n1.0\n4 0 0\n0 4 0\n0 0 4\nMg O\n1 1\nCartesian\n0 0 0\n${x} 0 0\n`
