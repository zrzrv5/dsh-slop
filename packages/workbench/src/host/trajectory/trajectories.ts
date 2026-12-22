import { createTrajectoryOpener, type SummarizeStructure, type TrajectoryOpener } from '@dsh-slop/trajectory'
import { MachineIoError, type FileVersion, type MachineFiles, type TrajectoryReader } from '@dsh-slop/workbench-contract'
import { errorCode, MachineOffError } from '../http.ts'
import type { ViewerFailureCode } from '../../protocol.ts'
import type { IdleSource } from './idle-source.ts'
import { trajectorySources, versionsOf, type TrajectoryTarget } from './sources.ts'

/** Long enough for a card to follow its tool call, or a page to reconnect, without reading the file again. */
const LINGER_MS = 10_000
const MIB = 1 << 20

export interface OpenRequest extends TrajectoryTarget {
  /** Element symbols by LAMMPS type, or by species order where a file has none. */
  readonly elements?: readonly string[]
}

/** One user of a trajectory. Several share one reader while the files stay the same. */
export interface TrajectoryLease {
  readonly reader: TrajectoryReader
  readonly versions: readonly FileVersion[]
  readonly files: readonly string[]
  release(): void
}

interface Shared {
  readonly key: string
  readonly sources: readonly IdleSource[]
  readonly versions: readonly FileVersion[]
  readonly opening: AbortController
  readonly reader: Promise<TrajectoryReader>
  users: number
  timer?: ReturnType<typeof setTimeout>
}

/** Every trajectory open on this Host. All of them share one memory limit and one set of threads. */
export class Trajectories {
  private readonly shared = new Map<string, Shared>()
  private opener: TrajectoryOpener | undefined

  constructor(private readonly files: () => MachineFiles | undefined, private readonly lingerMs = LINGER_MS) {}

  /** `onBytes` reports the way to the first frame. */
  async open({ elements, ...target }: OpenRequest, signal: AbortSignal, onBytes?: (read: number, total: number) => void): Promise<TrajectoryLease> {
    const files = this.files()
    if (files === undefined) throw new MachineOffError()
    const sources = await trajectorySources(files, target, signal)
    const versions = versionsOf(sources)
    const key = JSON.stringify([target.machineId, target.path, sources.map(({ name }) => name), versions, elements ?? []])
    let entry = this.shared.get(key)
    if (entry === undefined) {
      const opening = new AbortController()
      entry = { key, sources, versions, opening, users: 0, reader: this.engine().open(sources, { signal: opening.signal, ...(elements === undefined ? {} : { elements }) }) }
      this.shared.set(key, entry)
      const mine = entry, forget = (): void => { if (this.shared.get(key) === mine) this.shared.delete(key) }
      // A reader that stopped part-way never continues, so whoever asks next gets a new one.
      entry.reader.then(reader => { reader.onProgress(({ failure }) => { if (failure !== undefined) forget() }) }, forget)
    } else void Promise.all(sources.map(async source => { await source.close() }))

    const held = entry
    clearTimeout(held.timer)
    held.users++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (--held.users > 0) return
      held.timer = setTimeout(() => { void this.drop(held) }, this.lingerMs)
      held.timer.unref()
    }
    const report = onBytes === undefined ? undefined : setInterval(() => { onBytes(sum(held.sources, 'delivered'), sum(held.sources, 'size')) }, 250)
    try {
      const reader = await until(held.reader, signal)
      return { reader, versions, files: sources.map(({ name }) => name), release }
    } catch (error) {
      release()
      // Nobody waits for the first frame any more, so stop reading towards it.
      if (signal.aborted && held.users === 0) void this.drop(held)
      throw error
    } finally { clearInterval(report) }
  }

  readonly summarize: SummarizeStructure = async (topology, frame, options) => await this.engine().summarizeStructure(topology, frame, options)

  /** Close every trajectory, also those in use. */
  async close(): Promise<void> {
    await Promise.all([...this.shared.values()].map(async entry => { await this.drop(entry) }))
    const { opener } = this
    this.opener = undefined
    await opener?.close()
  }

  private engine(): TrajectoryOpener { return this.opener ??= createTrajectoryOpener({ sourceCacheBytes: 256 * MIB, frameCacheBytes: 96 * MIB }) }

  private async drop(entry: Shared): Promise<void> {
    clearTimeout(entry.timer)
    if (this.shared.get(entry.key) === entry) this.shared.delete(entry.key)
    entry.opening.abort(new MachineIoError('aborted', 'The trajectory was closed.'))
    await entry.reader.then(async reader => { await reader.close() }, () => undefined)
  }
}

/** The connection was lost while reading; the file itself may be fine. */
export function interrupted(error: unknown): boolean {
  return ['not-connected', 'transport', 'busy'].includes(errorCode(error) ?? '')
}

const sum = (sources: readonly IdleSource[], field: 'delivered' | 'size'): number => sources.reduce((total, source) => total + source[field], 0)

async function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void
  const aborted = new Promise<never>((_, reject) => { abort = () => { reject(signal.reason as Error) }; signal.addEventListener('abort', abort, { once: true }) })
  try { return await Promise.race([work, aborted]) } finally { signal.removeEventListener('abort', abort!) }
}

/** What the viewer is told about a failure. An unexpected one keeps its text on the Host. */
export function describeTrajectoryFailure(error: unknown): { readonly code: ViewerFailureCode; readonly message: string } | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof MachineOffError) return { code: 'machine-off', message }
  const code = errorCode(error)
  if (code !== undefined) return { code, message }
  // A run that has only just started, or was killed before its first write.
  if (/found none$|inside the first one$/u.test(message)) return { code: 'no-frames', message }
  return error instanceof Error && ['TrajectoryFormatError', 'RangeError'].includes(error.name) ? { code: 'unreadable', message } : undefined
}
