import type { TrajectorySource, ViewerState } from '@dsh-slop/trajectory-ui'
import type { FileSnapshot, TrajectoryRequest } from '../../protocol.ts'
import { baseName, displayName, parentPath } from '../paths.ts'
import { Store } from '../store.ts'
import { isConnectionFailure, TrajectoryFailure, type HostTrajectory, type TrajectoryLink, type TrajectoryStatus } from './link.ts'

/** What a viewer tab shows. `view` is where another view of it left off. */
export type ViewerTabParams = TrajectoryRequest & {
  /** Absent for files on the Host. */
  readonly machineName?: string
  readonly view?: Partial<ViewerState>
}

export function viewerKey({ path, parts, elements, ...place }: TrajectoryRequest): string {
  return JSON.stringify(['machineId' in place ? place.machineId : [place.sessionId], path, [...parts ?? []].sort(), elements ?? []])
}

/** `00/POSCAR` needs its folder; `Run.dump.gz` does not. */
export function structureName(path: string): string {
  const name = baseName(path)
  return displayName(/^(?:POSCAR|CONTCAR|XDATCAR|OUTCAR|coord|set\.|data\.)/u.test(name) && parentPath(path) !== '/' ? `${baseName(parentPath(path))}/${name}` : name)
}

/** A viewer tab's title, from the address that DSH gives it. */
export function viewerTitle(address: string): string {
  try {
    const key = JSON.parse(decodeURIComponent(address.slice(address.lastIndexOf('/') + 1))) as unknown
    return Array.isArray(key) && typeof key[1] === 'string' ? structureName(key[1]) : ''
  } catch { return '' }
}

export type TrajectoryState =
  | { readonly phase: 'loading'; readonly bytesRead?: number; readonly bytesTotal?: number }
  | { readonly phase: 'failed'; readonly failure: TrajectoryFailure }
  | ({ readonly phase: 'ready'; readonly client: HostTrajectory } & TrajectoryStatus & {
    /** The files are no longer those of the snapshot that was asked for. */
    readonly replaced: boolean
    /** Newer frames are on their way. Until then the earlier ones stay. */
    readonly refreshing: boolean
  })

const CHECK_MS = 60_000

/** Wait until at least as many frames are known as before, or no more will be. */
async function caughtUp(client: HostTrajectory, frames: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const look = (): void => {
      const { indexedFrames, complete, failure } = client.progress
      if (signal.aborted) reject(new TrajectoryFailure('aborted', 'Cancelled.'))
      else if (!complete && failure === undefined && indexedFrames < frames) return
      else resolve()
      off()
      signal.removeEventListener('abort', look)
    }
    const off = client.onProgress(look)
    signal.addEventListener('abort', look, { once: true })
    look()
  })
}

/** One trajectory from asking for it to closing it. */
export class OpenTrajectory {
  readonly state = new Store<TrajectoryState>({ phase: 'loading' })
  private attempt = new AbortController()
  private refreshing = false
  private checkedAt = 0

  /** With `known`, the files are opened as they were then, as long as they still have that content. */
  constructor(private readonly request: TrajectoryRequest, private readonly link: TrajectoryLink, private readonly known?: readonly FileSnapshot[]) {}

  async load(): Promise<void> {
    this.close()
    const { signal } = this.attempt = new AbortController()
    this.state.set({ phase: 'loading' })
    try {
      const onBytes = (bytesRead: number, bytesTotal: number): void => { if (!signal.aborted) this.state.set({ phase: 'loading', bytesRead, bytesTotal }) }
      let replaced = false
      const client = await this.link.open(this.files, { signal, known: this.known, onBytes }).catch(async (error: unknown) => {
        if (this.known === undefined || !(error instanceof TrajectoryFailure) || error.code !== 'stale-version') throw error
        replaced = true
        return await this.link.open(this.files, { signal, onBytes })
      })
      this.show(client, signal, replaced)
    } catch (error) {
      if (!signal.aborted) this.state.set({ phase: 'failed', failure: error instanceof TrajectoryFailure ? error : new TrajectoryFailure('unreadable', String(error)) })
    }
  }

  /** Take up what was added to the files. The earlier frames stay until as many are found again. */
  async refresh(): Promise<void> {
    const state = this.state.getSnapshot(), { signal } = this.attempt
    if (state.phase !== 'ready' || this.refreshing) return
    this.refreshing = true
    this.state.set({ ...state, refreshing: true })
    let next: HostTrajectory | undefined
    try {
      next = await this.link.open(this.files, { signal })
      await caughtUp(next, state.client.progress.indexedFrames, signal)
      this.refreshing = false
      this.show(next, signal, false)
      state.client.close()
    } catch (error) {
      this.refreshing = false
      if (signal.aborted) { next?.close(); return }
      const now = this.state.getSnapshot()
      if (error instanceof TrajectoryFailure && isConnectionFailure(error.code)) { if (now.phase === 'ready') this.state.set({ ...now, refreshing: false }) } else await this.load()
    }
  }

  /** For a viewer on screen: look now and then whether its files grew. */
  check(everyMs = CHECK_MS): void {
    const state = this.state.getSnapshot()
    if (state.phase !== 'ready' || Date.now() - this.checkedAt < everyMs) return
    this.checkedAt = Date.now()
    state.client.check()
  }

  /** The Machine is ready again: continue what a missing connection stopped. */
  resume(): void {
    const state = this.state.getSnapshot()
    if (state.phase === 'failed' && isConnectionFailure(state.failure.code)) void this.load()
    if (state.phase === 'ready' && state.lost !== undefined) state.client.retry()
  }

  private get files(): TrajectoryRequest {
    const { path, parts, elements } = this.request
    return { ...('machineId' in this.request ? { machineId: this.request.machineId } : { sessionId: this.request.sessionId }), path, ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }) }
  }

  private show(client: HostTrajectory, signal: AbortSignal, replaced: boolean): void {
    if (signal.aborted) { client.close(); return }
    this.checkedAt = Date.now()
    const show = (): void => { this.state.set({ phase: 'ready', client, replaced, refreshing: this.refreshing, ...client.status }) }
    client.onStatus(show)
    show()
  }

  close(): void {
    this.attempt.abort()
    this.refreshing = false
    const state = this.state.getSnapshot()
    if (state.phase === 'ready') state.client.close()
  }
}

/** The state in the form that the viewer reads. */
export function sourceOf(state: TrajectoryState): TrajectorySource {
  if (state.phase === 'ready') return { status: 'ready', client: state.client }
  if (state.phase === 'loading') return { status: 'loading', ...(state.bytesTotal === undefined ? {} : { bytesRead: state.bytesRead!, bytesTotal: state.bytesTotal }) }
  const { code, message } = state.failure
  if (code === 'machine-off' || code === 'offline') return { status: 'error', code: 'transport', detail: message }
  return { status: 'error', code: code === 'outside-workspace' ? 'permission-denied' : code, detail: message }
}

/** What keeps a trajectory from being read although its file may be fine. */
export function connectionFailure(state: TrajectoryState): TrajectoryFailure | undefined {
  const failure = state.phase === 'failed' ? state.failure : state.phase === 'ready' ? state.lost : undefined
  return failure !== undefined && isConnectionFailure(failure.code) ? failure : undefined
}

/** Where a view was, for when its tab is shown again. */
export class ViewMemory {
  private goal: number | undefined
  private first: number | undefined

  constructor(private view?: Partial<ViewerState>) { this.goal = view?.frame }

  /** For a viewer that is about to appear. */
  restore(): Partial<ViewerState> | undefined {
    this.first = undefined
    return this.view
  }

  /** While its frame is not indexed yet, the viewer reports another one. The frame it waits for stays until someone moves. */
  remember(state: ViewerState): void {
    this.first ??= state.frame
    if (state.frame !== this.first || state.frame === this.goal) this.goal = undefined
    this.view = this.goal === undefined ? state : { ...state, frame: this.goal }
  }
}

interface ViewerTab {
  readonly trajectory: OpenTrajectory
  params: ViewerTabParams
  memory: ViewMemory
  /** Counts the times that a card sent its own view here. */
  revision: number
}

/** Open viewers by DSH content id. They live until their tab closes. */
export class Viewers {
  private readonly open = new Map<string, ViewerTab>()

  constructor(private readonly link: TrajectoryLink) {}

  ensure(id: string, params: ViewerTabParams): ViewerTab {
    let tab = this.open.get(id)
    if (tab === undefined) {
      tab = { trajectory: new OpenTrajectory(params, this.link), params, memory: new ViewMemory(params.view), revision: 0 }
      this.open.set(id, tab)
      void tab.trajectory.load()
    } else if (tab.params !== params) {
      tab.params = params
      if (params.view !== undefined) { tab.memory = new ViewMemory(params.view); tab.revision++ }
    }
    return tab
  }

  close(id: string): void {
    this.open.get(id)?.trajectory.close()
    this.open.delete(id)
  }

  dispose(): void { for (const id of this.open.keys()) this.close(id) }
}
