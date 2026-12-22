import { decodeFrame, type Frame, type TrajectoryClient, type TrajectoryHeader, type TrajectoryProgress } from '@dsh-slop/workbench-contract'
import { FRAME_PREFIX, TRAJECTORY_PATH, trajectoryProtocol, type FileSnapshot, type TrajectoryAsk, type TrajectoryNews, type TrajectoryRequest, type ViewerFailureCode } from '../../protocol.ts'
import type { HostNonce } from '../api.ts'

export type TrajectoryFailureCode = ViewerFailureCode | 'offline'

export class TrajectoryFailure extends Error {
  override readonly name = 'TrajectoryFailure'
  constructor(readonly code: TrajectoryFailureCode, message: string) { super(message) }
}

/** The way to the file is blocked; the file itself may be fine. After a restart the Host does not know the Session until it is open again. */
export const isConnectionFailure = (code: TrajectoryFailureCode): boolean => ['not-connected', 'busy', 'transport', 'machine-off', 'offline', 'outside-workspace'].includes(code)

const asFailure = (error: unknown): TrajectoryFailure => error instanceof TrajectoryFailure ? error : new TrajectoryFailure('offline', 'The Host did not answer.')
const cancelled = (): TrajectoryFailure => new TrajectoryFailure('aborted', 'Cancelled.')

/** The parts of a WebSocket used here. */
export type LinkSocket = Pick<WebSocket, 'send' | 'close' | 'binaryType' | 'onmessage' | 'onclose'>

/** Open a socket to the Host. A refusal may mean that the Host restarted, so the nonce is read again once. */
export function connectTrajectories(nonce: HostNonce): () => Promise<LinkSocket> {
  const connect = async (): Promise<LinkSocket> => await new Promise((resolve, reject) => {
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${TRAJECTORY_PATH}`, trajectoryProtocol(nonce.current() ?? ''))
    socket.onopen = () => { resolve(socket) }
    socket.onclose = () => { reject(new TrajectoryFailure('offline', 'The Host did not answer.')) }
  })
  return async () => {
    if (nonce.current() === undefined) await nonce.refresh()
    try { return await connect() } catch (error) {
      if (await nonce.refresh()) return await connect()
      throw error
    }
  }
}

interface Channel {
  receive(news: TrajectoryNews): void
  frame(request: number, frame: Frame): void
  lost(): void
}

const REST_MS = 5_000
const RETRY_MS = [500, 1_000, 2_000, 5_000, 15_000] as const
const retryDelay = (attempt: number): number => RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!

export interface StartOptions {
  readonly signal: AbortSignal
  /** Open the files as they were then. */
  readonly known?: readonly FileSnapshot[] | undefined
  readonly onBytes?: (read: number, total: number) => void
}

/** One connection per page for all its trajectories. It exists only while one is open. */
export class TrajectoryLink {
  private socket: Promise<LinkSocket> | undefined
  private readonly channels = new Map<number, Channel>()
  private nextId = 1
  private rest: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly connect: () => Promise<LinkSocket>) {}

  /** Resolves once the first frame is here. */
  async open(trajectory: TrajectoryRequest, options: StartOptions): Promise<HostTrajectory> {
    return new HostTrajectory(this, trajectory, await this.start(trajectory, options))
  }

  /** Ask the Host to open a trajectory and wait for its header and first frame. */
  async start(trajectory: TrajectoryRequest, { signal, known, onBytes }: StartOptions): Promise<Started> {
    if (signal.aborted) throw cancelled()
    const id = this.nextId++
    let abort = (): void => undefined
    try {
      return await new Promise<Started>((resolve, reject) => {
        let opened: Extract<TrajectoryNews, { type: 'opened' }> | undefined
        abort = () => { reject(cancelled()) }
        signal.addEventListener('abort', abort, { once: true })
        this.channels.set(id, {
          receive: news => {
            if (news.type === 'opening') onBytes?.(news.bytesRead, news.bytesTotal)
            else if (news.type === 'grown' && opened !== undefined) opened = { ...opened, grown: true }
            else if (news.type === 'opened') opened = news
            else if (news.type === 'progress' && opened !== undefined) opened = { ...opened, progress: news.progress }
            else if (news.type === 'failed') reject(new TrajectoryFailure(news.code, news.message))
          },
          frame: (_request, { topology, ...first }) => { if (opened !== undefined && topology !== undefined) resolve({ id, header: { ...opened.header, topology }, progress: opened.progress, snapshot: opened.snapshot, grown: opened.grown, first }) },
          lost: () => { reject(new TrajectoryFailure('offline', 'The Host did not answer.')) },
        })
        this.ask({ type: 'open', id, trajectory, ...(known === undefined ? {} : { known }) }).catch(reject)
      })
    } catch (error) {
      this.end(id)
      throw asFailure(error)
    } finally { signal.removeEventListener('abort', abort) }
  }

  attach(id: number, channel: Channel): void { this.channels.set(id, channel) }

  async ask(message: TrajectoryAsk): Promise<void> {
    clearTimeout(this.rest)
    const socket = await (this.socket ??= this.dial())
    socket.send(JSON.stringify(message))
  }

  /** Forget a trajectory, here and on the Host. */
  end(id: number): void {
    if (!this.channels.delete(id)) return
    if (this.socket !== undefined) void this.ask({ type: 'close', id }).catch(() => undefined).then(() => {
      clearTimeout(this.rest)
      if (this.channels.size === 0) this.rest = setTimeout(() => { this.close() }, REST_MS)
    })
  }

  close(): void {
    clearTimeout(this.rest)
    const { socket } = this
    this.socket = undefined
    void socket?.then(open => { open.onclose = null; open.close() }, () => undefined)
    this.lose()
  }

  private async dial(): Promise<LinkSocket> {
    let socket: LinkSocket
    try { socket = await this.connect() } catch (error) {
      this.socket = undefined
      throw error
    }
    socket.binaryType = 'arraybuffer'
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === 'string') {
        const news = JSON.parse(data) as TrajectoryNews
        this.channels.get(news.id)?.receive(news)
        return
      }
      const head = new DataView(data)
      this.channels.get(head.getUint32(0, true))?.frame(head.getUint32(4, true), decodeFrame(new Uint8Array(data, FRAME_PREFIX)))
    }
    socket.onclose = () => { this.socket = undefined; this.lose() }
    return socket
  }

  private lose(): void {
    const channels = [...this.channels.values()]
    this.channels.clear()
    for (const channel of channels) channel.lost()
  }
}

interface Started {
  readonly id: number
  readonly header: TrajectoryHeader
  readonly progress: TrajectoryProgress
  readonly snapshot: readonly FileSnapshot[]
  readonly grown: boolean
  readonly first: Frame
}

/** What the user should know about a trajectory that is open. */
export interface TrajectoryStatus {
  /** Why the link is lost. Absent while it is live. */
  readonly lost?: TrajectoryFailure
  /** A file was replaced or shortened. Loaded frames still show the version that was opened. */
  readonly changed: boolean
  /** The files only have more bytes than when they were opened. Everything that was opened can still be read. */
  readonly grown: boolean
}

/**
 * A trajectory that lives on the Host. When the way to it is cut, the link is `lost` until the files are
 * reachable again. It then goes on with their content of the time when they were opened.
 */
export class HostTrajectory implements TrajectoryClient {
  readonly header: TrajectoryHeader
  readonly snapshot: readonly FileSnapshot[]
  progress: TrajectoryProgress
  status: TrajectoryStatus
  private readonly first: Frame
  private id: number | undefined
  private nextRequest = 1
  private readonly requests = new Map<number, (error: Error | undefined, frame?: Frame) => void>()
  private readonly progressListeners = new Set<(progress: TrajectoryProgress) => void>()
  private readonly linkListeners = new Set<(link: 'live' | 'lost') => void>()
  private readonly statusListeners = new Set<(status: TrajectoryStatus) => void>()
  private readonly lifetime = new AbortController()
  private repairing = false
  private hurry = (): void => undefined

  constructor(private readonly host: TrajectoryLink, private readonly trajectory: TrajectoryRequest, { id, header, progress, snapshot, grown, first }: Started) {
    this.header = header
    this.progress = progress
    this.snapshot = snapshot
    this.status = { changed: false, grown }
    this.first = first
    this.adopt(id)
  }

  get link(): 'live' | 'lost' { return this.status.lost === undefined ? 'live' : 'lost' }
  onProgress(listener: (progress: TrajectoryProgress) => void): () => void { return subscribe(this.progressListeners, listener) }
  onLink(listener: (link: 'live' | 'lost') => void): () => void { return subscribe(this.linkListeners, listener) }
  onStatus(listener: (status: TrajectoryStatus) => void): () => void { return subscribe(this.statusListeners, listener) }

  async frame(index: number, signal?: AbortSignal): Promise<Frame> {
    if (index === 0) return this.first
    try { return await this.request(index, signal) } catch (error) {
      const failure = asFailure(error)
      if (isConnectionFailure(failure.code)) this.lose(failure, index)
      if (failure.code === 'stale-version') this.outdated()
      throw failure
    }
  }

  /** Ask the Host to look whether the files grew or were replaced. */
  check(): void {
    const { id, status: { lost, changed, grown } } = this
    if (id !== undefined && lost === undefined && !changed && !grown) void this.host.ask({ type: 'check', id }).catch(() => undefined)
  }

  /** Try a lost link now instead of at the next attempt. */
  retry(): void { this.hurry() }

  close(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.release(cancelled())
    for (const listeners of [this.progressListeners, this.linkListeners, this.statusListeners]) listeners.clear()
  }

  private async request(index: number, signal?: AbortSignal): Promise<Frame> {
    const { id } = this
    if (signal?.aborted === true || this.lifetime.signal.aborted) throw cancelled()
    if (this.status.changed) throw changedFailure()
    if (id === undefined) throw new TrajectoryFailure('offline', 'The connection is lost.')
    const request = this.nextRequest++
    let abort = (): void => undefined
    try {
      return await new Promise<Frame>((resolve, reject) => {
        this.requests.set(request, (error, frame) => { if (error === undefined) resolve(frame!); else reject(error) })
        abort = () => { reject(cancelled()); void this.host.ask({ type: 'cancel', id, request }).catch(() => undefined) }
        signal?.addEventListener('abort', abort, { once: true })
        this.host.ask({ type: 'frame', id, request, index }).catch(reject)
      })
    } finally {
      this.requests.delete(request)
      signal?.removeEventListener('abort', abort)
    }
  }

  private adopt(id: number): void {
    this.id = id
    this.host.attach(id, {
      receive: news => {
        if (news.type === 'progress') this.advance(news.progress)
        if (news.type === 'grown') this.setStatus({ ...this.status, grown: true })
        if (news.type !== 'failed') return
        const failure = new TrajectoryFailure(news.code, news.message)
        if (news.request !== undefined) this.requests.get(news.request)?.(failure)
        else if (isConnectionFailure(news.code)) this.gone(failure)
        else this.outdated()
      },
      frame: (request, frame) => { this.requests.get(request)?.(undefined, frame) },
      lost: () => { this.gone(new TrajectoryFailure('offline', 'The connection is lost.')) },
    })
  }

  /** The Host no longer has this trajectory open. */
  private gone(failure: TrajectoryFailure): void {
    this.lose(failure)
    this.release(failure)
  }

  private release(reason: Error): void {
    if (this.id !== undefined) this.host.end(this.id)
    this.id = undefined
    for (const settle of this.requests.values()) settle(reason)
  }

  /** After a reconnect the Host counts from the start again. What was known stays known, because the version is the same. */
  private advance(progress: TrajectoryProgress): void {
    const { indexedFrames, complete } = this.progress
    if (complete || progress.indexedFrames < indexedFrames) return
    this.progress = progress
    for (const listener of this.progressListeners) listener(progress)
  }

  private lose(failure: TrajectoryFailure, wanted?: number): void {
    if (this.lifetime.signal.aborted || this.status.changed) return
    this.setStatus({ ...this.status, lost: failure })
    if (!this.repairing) void this.repair(wanted)
  }

  private setStatus(status: TrajectoryStatus): void {
    const { link } = this, { lost, changed, grown } = this.status
    if (lost?.code === status.lost?.code && changed === status.changed && grown === status.grown) return
    this.status = status
    if (link !== this.link) for (const listener of this.linkListeners) listener(this.link)
    for (const listener of this.statusListeners) listener(status)
  }

  /** Try until the files can be read again. */
  private async repair(wanted: number | undefined): Promise<void> {
    this.repairing = true
    const { signal } = this.lifetime
    try {
      for (let attempt = 0; ; attempt++) {
        await this.pause(retryDelay(attempt))
        if (signal.aborted || this.status.changed) return
        try {
          if (this.id === undefined) {
            const started = await this.host.start(this.trajectory, { signal, known: this.snapshot })
            this.adopt(started.id)
            this.advance(started.progress)
            if (started.grown) this.setStatus({ ...this.status, grown: true })
          } else if (wanted !== undefined) await this.request(wanted)
          this.restored()
          return
        } catch (error) {
          const failure = asFailure(error)
          if (signal.aborted) return
          if (isConnectionFailure(failure.code)) { this.setStatus({ ...this.status, lost: failure }); continue }
          // The file is reachable. If it does not open any more, it was replaced or removed.
          if (this.id === undefined || failure.code === 'stale-version') this.outdated()
          else this.restored()
          return
        }
      }
    } finally { this.repairing = false }
  }

  private restored(): void {
    const { lost: _, ...status } = this.status
    this.setStatus(status)
  }

  private async pause(ms: number): Promise<void> {
    const { signal } = this.lifetime
    if (signal.aborted) return
    await new Promise<void>(resolve => {
      const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); this.hurry = () => undefined; resolve() }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
      this.hurry = done
    })
  }

  /** Nothing more of the opened version can be read. */
  private outdated(): void {
    if (this.status.changed) return
    this.setStatus({ changed: true, grown: false })
    const { progress } = this
    if (!progress.complete && progress.failure === undefined) {
      this.progress = { ...progress, failure: { source: this.header.sources[0] ?? '', message: changedFailure().message } }
      for (const listener of this.progressListeners) listener(this.progress)
    }
    this.release(changedFailure())
  }
}

const changedFailure = (): TrajectoryFailure => new TrajectoryFailure('stale-version', 'The file was replaced or shortened after it was opened.')

function subscribe<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
