import type { TrajectorySource, ViewerState } from '@dsh-slop/trajectory-ui'
import type { TrajectoryRequest } from '../../protocol.ts'
import { WorkbenchError } from '../api.ts'
import { baseName, displayName, parentPath } from '../paths.ts'
import { Store } from '../store.ts'
import { isConnectionFailure, TrajectoryFailure, type HostTrajectory, type TrajectoryLink, type TrajectoryStatus } from './link.ts'

/** What a viewer tab shows. `view` is where another view of it left off. */
export interface ViewerTabParams extends TrajectoryRequest {
  readonly machineName: string
  readonly view?: Partial<ViewerState>
}

export function viewerKey({ machineId, path, parts, elements }: TrajectoryRequest): string {
  return JSON.stringify([machineId, path, [...parts ?? []].sort(), elements ?? []])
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
  | ({ readonly phase: 'ready'; readonly client: HostTrajectory } & TrajectoryStatus)

/** One trajectory from asking for it to closing it. */
export class OpenTrajectory {
  readonly state = new Store<TrajectoryState>({ phase: 'loading' })
  private attempt = new AbortController()

  constructor(private readonly request: TrajectoryRequest, private readonly link: TrajectoryLink) {}

  async load(): Promise<void> {
    this.close()
    const { signal } = this.attempt = new AbortController()
    this.state.set({ phase: 'loading' })
    try {
      const { machineId, path, parts, elements } = this.request
      const client = await this.link.open({ machineId, path, ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }) }, {
        signal, onBytes: (bytesRead, bytesTotal) => { if (!signal.aborted) this.state.set({ phase: 'loading', bytesRead, bytesTotal }) },
      })
      if (signal.aborted) { client.close(); return }
      const show = (): void => { this.state.set({ phase: 'ready', client, ...client.status }) }
      client.onStatus(show)
      show()
    } catch (error) {
      if (!signal.aborted) this.state.set({ phase: 'failed', failure: error instanceof TrajectoryFailure ? error : new TrajectoryFailure('unreadable', String(error)) })
    }
  }

  /** The Machine is ready again: continue what a missing connection stopped. */
  resume(): void {
    const state = this.state.getSnapshot()
    if (state.phase === 'failed' && isConnectionFailure(state.failure.code)) void this.load()
    if (state.phase === 'ready' && state.lost !== undefined) state.client.retry()
  }

  close(): void {
    this.attempt.abort()
    const state = this.state.getSnapshot()
    if (state.phase === 'ready') state.client.close()
  }
}

/** The state in the form that the viewer reads. */
export function sourceOf(state: TrajectoryState): TrajectorySource {
  if (state.phase === 'ready') return { status: 'ready', client: state.client }
  if (state.phase === 'loading') return { status: 'loading', ...(state.bytesTotal === undefined ? {} : { bytesRead: state.bytesRead!, bytesTotal: state.bytesTotal }) }
  const { code, message } = state.failure
  return code === 'machine-off' || code === 'offline' ? { status: 'error', code: 'transport', detail: message } : { status: 'error', code, detail: message }
}

/** The reason why the connection keeps a trajectory from being read, in the form that `ConnectionNotice` reads. */
export function connectionFailure(state: TrajectoryState): WorkbenchError | undefined {
  const failure = state.phase === 'failed' ? state.failure : state.phase === 'ready' ? state.lost : undefined
  if (failure === undefined || !isConnectionFailure(failure.code)) return undefined
  return new WorkbenchError(failure.code as 'transport', failure.message)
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
