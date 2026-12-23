import { createTrajectoryOpener, type TrajectoryOpener } from '@dsh-slop/trajectory'
import { MachineIoError, type MachineFiles, type TrajectoryReader } from '@dsh-slop/workbench-contract'
import { errorCode, MachineOffError } from '../http.ts'
import type { FileSnapshot, TrajectoryRequest, ViewerFailureCode } from '../../protocol.ts'
import { HostFiles, OutsideWorkspaceError, withSlashes, type WorkspaceOf } from '../host-files.ts'
import type { IdleSource } from './idle-source.ts'
import { isOnMachine, machinePlace, type Place, type PlaceFiles } from './place.ts'
import { sourcesAt, trajectorySources } from './sources.ts'

/** Long enough for a card to follow its tool call, or a page to reconnect, without reading the file again. */
const LINGER_MS = 10_000
/** Several pages may ask at the same time, or one after the other. */
const CHECK_MS = 20_000
/** Data sets of many files are written once and do not grow. */
const MAX_CHECKED = 100
const MIB = 1 << 20

export interface OpenOptions {
  readonly signal: AbortSignal
  /** Open the files as they were then. Bytes that were added since do not count. */
  readonly known?: readonly FileSnapshot[]
  /** Reports the way to the first frame. */
  readonly onBytes?: (read: number, total: number) => void
}

/** One user of a trajectory. Several share one reader while the files stay the same. */
export interface TrajectoryLease {
  readonly reader: TrajectoryReader
  readonly snapshot: readonly FileSnapshot[]
  readonly files: readonly string[]
  /** The files have more bytes than this trajectory shows. */
  readonly grown: boolean
  onGrown(listener: () => void): () => void
  /** Look for growth. Throws when a file is no longer the same. */
  check(): Promise<void>
  release(): void
}

interface Shared {
  readonly key: string
  readonly onMachine: boolean
  readonly sources: readonly IdleSource[]
  readonly opening: AbortController
  readonly reader: Promise<TrajectoryReader>
  readonly grownListeners: Set<() => void>
  users: number
  checking?: Promise<void>
  checkedAt: number
  timer?: ReturnType<typeof setTimeout>
}

export interface TrajectoryServices {
  /** Absent while the Machine component is off. */
  readonly machineFiles: () => MachineFiles | undefined
  readonly workspaceOf: WorkspaceOf
}

/** Every trajectory open on this Host. All of them share one memory limit and one set of threads. */
export class Trajectories {
  private readonly shared = new Map<string, Shared>()
  private opener: TrajectoryOpener | undefined

  constructor(private readonly services: TrajectoryServices, private readonly lingerMs = LINGER_MS, private readonly checkMs = CHECK_MS) {}

  /** The files of one place. A Host path is checked against the workspace each time it is used. */
  files(place: Place): PlaceFiles {
    if (!isOnMachine(place)) return this.hostFiles(place.sessionId)
    const files = this.services.machineFiles()
    if (files === undefined) throw new MachineOffError()
    return machinePlace(files, place.machineId)
  }

  hostFiles(sessionId: string): HostFiles { return new HostFiles(this.services.workspaceOf, sessionId) }

  async open({ elements, ...asked }: TrajectoryRequest, { signal, known, onBytes }: OpenOptions): Promise<TrajectoryLease> {
    const target = isOnMachine(asked) ? asked : { ...asked, path: withSlashes(asked.path), ...(asked.parts === undefined ? {} : { parts: asked.parts.map(part => withSlashes(part)) }) }
    const found = await trajectorySources(this.files(target), target, signal)
    const sources = known === undefined ? found : await sourcesAt(found, known)
    const key = JSON.stringify([isOnMachine(target) ? target.machineId : [target.sessionId], target.path, sources.map(({ name }) => name), sources.map(({ version }) => version), elements ?? []])
    let entry = this.shared.get(key)
    if (entry === undefined) {
      const opening = new AbortController()
      entry = { key, onMachine: isOnMachine(target), sources, opening, grownListeners: new Set(), users: 0, checkedAt: Date.now(), reader: this.engine().open(sources, { signal: opening.signal, ...(elements === undefined ? {} : { elements }) }) }
      this.shared.set(key, entry)
      const mine = entry, { grownListeners } = entry
      for (const source of sources) source.onGrown = () => { for (const listener of grownListeners) listener() }
      const forget = (): void => { if (this.shared.get(key) === mine) this.shared.delete(key) }
      // A reader that stopped part-way never continues, so whoever asks next gets a new one.
      entry.reader.then(reader => { reader.onProgress(({ failure }) => { if (failure !== undefined) forget() }) }, forget)
    } else {
      // The shared reader may not know yet what these sources found out.
      for (const [index, source] of sources.entries()) if (source.grown) entry.sources[index]?.growth()
      void Promise.all(sources.map(async source => { await source.close() }))
    }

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
      const snapshot = await until(Promise.all(held.sources.map(async source => await source.snapshot())), signal)
      return {
        reader, snapshot, files: sources.map(({ name }) => name), release,
        get grown() { return held.sources.some(source => source.grown) },
        onGrown: listener => { held.grownListeners.add(listener); return () => { held.grownListeners.delete(listener) } },
        check: async () => { await this.check(held) },
      }
    } catch (error) {
      release()
      // Nobody waits for the first frame any more, so stop reading towards it.
      if (signal.aborted && held.users === 0) void this.drop(held)
      throw error
    } finally { clearInterval(report) }
  }

  /** The Machine component went away. Trajectories on the Host stay. */
  async closeMachines(): Promise<void> { await this.dropAll(({ onMachine }) => onMachine) }

  /** Close every trajectory, also those in use. */
  async close(): Promise<void> {
    await this.dropAll(() => true)
    const { opener } = this
    this.opener = undefined
    await opener?.close()
  }

  private engine(): TrajectoryOpener { return this.opener ??= createTrajectoryOpener({ sourceCacheBytes: 256 * MIB, frameCacheBytes: 96 * MIB }) }

  /** One file after the other, so that a check needs one session and not many. */
  private async check(entry: Shared): Promise<void> {
    if (entry.sources.length > MAX_CHECKED || Date.now() - entry.checkedAt < this.checkMs) return
    await (entry.checking ??= (async () => {
      try { for (const source of entry.sources) await source.check() } finally {
        entry.checkedAt = Date.now()
        delete entry.checking
      }
    })())
  }

  private async dropAll(which: (entry: Shared) => boolean): Promise<void> {
    await Promise.all([...this.shared.values()].filter(which).map(async entry => { await this.drop(entry) }))
  }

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
  if (error instanceof OutsideWorkspaceError) return { code: 'outside-workspace', message }
  const code = errorCode(error)
  if (code !== undefined) return { code, message }
  // A run that has only just started, or was killed before its first write.
  if (/found none$|inside the first one$/u.test(message)) return { code: 'no-frames', message }
  return error instanceof Error && ['TrajectoryFormatError', 'RangeError'].includes(error.name) ? { code: 'unreadable', message } : undefined
}
