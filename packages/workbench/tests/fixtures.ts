import { MachineIoError, type FileStat, type FileVersion, type MachineFiles, type MachineTerminal, type MachineTerminals, type TextFile } from '@dsh-slop/workbench-contract'

export const version = (value: string): FileVersion => value as FileVersion

/** Files of one Machine, held in memory. Each write makes a new version. */
export class MemoryFiles {
  readonly texts = new Map<string, TextFile>()
  failure: MachineIoError | undefined
  private writes = 0

  put(path: string, text: string, eol: TextFile['eol'] = '\n'): void {
    this.texts.set(path, { text, encoding: 'utf-8', eol, version: version(`v${++this.writes}`) })
  }

  stat(path: string): FileStat {
    const file = this.texts.get(path)
    if (file === undefined) throw new MachineIoError('not-found', 'Gone')
    return { path, name: path.slice(path.lastIndexOf('/') + 1), kind: 'file', size: file.text.length, modifiedAt: 0, mode: 0o644, version: file.version }
  }

  readonly api: MachineFiles = {
    home: async () => '/home/ada',
    list: async ({ path }) => { this.check(); return { path, entries: [...this.texts.keys()].filter(item => item.slice(0, item.lastIndexOf('/')) === path).map(item => this.stat(item)) } },
    stat: async ({ path }) => { this.check(); return this.stat(path) },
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
    openBytes: async () => { throw new MachineIoError('unsupported', 'Not used here') },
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
