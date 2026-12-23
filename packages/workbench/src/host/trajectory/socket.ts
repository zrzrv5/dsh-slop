import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { encodeFrame, type FileVersion, type Frame, type TrajectoryHeader } from '@dsh-slop/workbench-contract'
import { admitLocalRequest, HttpAdmissionError } from '@dsh-slop/runtime-base/admission'
import WebSocket, { WebSocketServer } from 'ws'
import { z } from 'zod'
import { FRAME_PREFIX, trajectoryProtocol, type TrajectoryAsk, type TrajectoryNews } from '../../protocol.ts'
import { hostPath, path, target } from '../file-routes.ts'
import type { Admission } from '../http.ts'
import { isOnMachine } from './place.ts'
import { describeTrajectoryFailure, interrupted, type Trajectories, type TrajectoryLease } from './trajectories.ts'

const MAX_OPEN = 32
const MAX_REQUESTS = 16
/** Bytes on their way to one page. A slow phone gets fewer frames, not a growing queue. */
const MAX_BUFFERED = 8 << 20
const PROGRESS_MS = 100
const HEARTBEAT_MS = 30_000
/** Up to here a frame travels as float32, so a measured distance has no transport error. */
const EXACT_ATOMS = 20_000

const id = z.number().int().min(1).max(0xffff_ffff)
const filesAt = (path: z.ZodString) => ({ path, parts: z.array(path).max(100).exactOptional(), elements: z.array(z.string().min(1).max(3)).max(200).exactOptional() })
const snapshot = z.strictObject({ size: z.number().int().min(0), version: z.string().min(1).max(1024).transform(value => value as FileVersion), ends: z.string().max(100).exactOptional() })
const ask: z.ZodType<TrajectoryAsk> = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('open'), id,
    trajectory: z.union([z.strictObject({ machineId: target.machineId, ...filesAt(path) }), z.strictObject({ sessionId: z.string().min(1).max(256), ...filesAt(hostPath) })]),
    known: z.array(snapshot).max(3_000).exactOptional(),
  }),
  z.strictObject({ type: z.literal('check'), id }),
  z.strictObject({ type: z.literal('frame'), id, request: id, index: z.number().int().min(0) }),
  z.strictObject({ type: z.literal('cancel'), id, request: id }),
  z.strictObject({ type: z.literal('close'), id }),
])

/** Serves trajectories to pages. Everything a page opened ends with its connection. */
export class TrajectorySockets {
  private readonly server: WebSocketServer
  private readonly pages = new Set<Page>()
  private readonly heartbeat: ReturnType<typeof setInterval>

  constructor(private readonly trajectories: Trajectories, private readonly admission: Admission, private readonly warn: (error: unknown) => void) {
    const protocol = trajectoryProtocol(admission.nonce)
    this.server = new WebSocketServer({ noServer: true, maxPayload: 2 << 20, handleProtocols: offered => offered.has(protocol) ? protocol : false })
    this.heartbeat = setInterval(() => { for (const page of this.pages) page.check() }, HEARTBEAT_MS)
    this.heartbeat.unref()
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      admitLocalRequest(request, this.admission.nonce, false, this.admission.trustedHosts)
      if (request.url?.includes('?') === true) throw new HttpAdmissionError(400, 'query parameters are not allowed')
      const offered = request.headers['sec-websocket-protocol']?.split(',').map(protocol => protocol.trim()) ?? []
      // The browser cannot send the nonce header here, so an Origin is required as well.
      if (request.headers.origin === undefined || !offered.includes(trajectoryProtocol(this.admission.nonce))) throw new HttpAdmissionError(403, 'request nonce protocol required')
    } catch (error) {
      const status = error instanceof HttpAdmissionError ? error.status : 400
      socket.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    this.server.handleUpgrade(request, socket, head, connection => {
      const page = new Page(connection, this.trajectories, this.warn)
      this.pages.add(page)
      connection.once('close', () => { this.pages.delete(page); page.end() })
    })
  }

  /** The Machine component went away: tell the pages, then forget what they had open. */
  machineOff(): void { for (const page of this.pages) page.machineOff() }

  close(): void {
    clearInterval(this.heartbeat)
    for (const page of this.pages) page.end()
    this.server.close()
  }
}

interface Opened {
  readonly onMachine: boolean
  readonly lifetime: AbortController
  readonly requests: Map<number, AbortController>
  lease?: TrajectoryLease
  unfollow?: () => void
}

class Page {
  private readonly open = new Map<number, Opened>()
  private readonly drained = new Set<() => void>()
  private alive = true

  constructor(private readonly socket: WebSocket, private readonly trajectories: Trajectories, private readonly warn: (error: unknown) => void) {
    socket.on('message', (data, binary) => {
      try {
        if (binary) throw new Error('Text expected')
        this.receive(ask.parse(JSON.parse(String(data))))
      } catch { socket.close(1008, 'invalid message') }
    })
    socket.on('pong', () => { this.alive = true })
    socket.on('error', () => { socket.terminate() })
  }

  /** A phone that disappeared never says goodbye. */
  check(): void {
    if (!this.alive) { this.socket.terminate(); return }
    this.alive = false
    this.socket.ping()
  }

  machineOff(): void {
    for (const [id, { onMachine }] of this.open) {
      if (!onMachine) continue
      this.close(id)
      this.tell({ type: 'failed', id, code: 'machine-off', message: 'The Machine component is off.' })
    }
  }

  end(): void {
    for (const id of this.open.keys()) this.close(id)
    this.wake()
    this.socket.terminate()
  }

  private receive(message: TrajectoryAsk): void {
    const opened = this.open.get(message.id)
    switch (message.type) {
      case 'open':
        if (opened !== undefined) throw new Error('This id is in use')
        if (this.open.size >= MAX_OPEN) { this.tell({ type: 'failed', id: message.id, code: 'busy', message: `This page already has ${MAX_OPEN} trajectories open.` }); return }
        void this.start(message)
        return
      case 'frame': if (opened !== undefined) void this.send(message.id, opened, message.request, message.index); return
      case 'check': if (opened?.lease !== undefined) void this.look(message.id, opened, opened.lease); return
      case 'cancel': opened?.requests.get(message.request)?.abort(); return
      case 'close': this.close(message.id)
    }
  }

  private async start({ id, trajectory, known }: Extract<TrajectoryAsk, { type: 'open' }>): Promise<void> {
    const opened: Opened = { onMachine: isOnMachine(trajectory), lifetime: new AbortController(), requests: new Map() }, { signal } = opened.lifetime
    this.open.set(id, opened)
    try {
      const lease = await this.trajectories.open(trajectory, {
        signal, ...(known === undefined ? {} : { known }), onBytes: (bytesRead, bytesTotal) => { this.tell({ type: 'opening', id, bytesRead, bytesTotal }) },
      })
      if (signal.aborted) { lease.release(); return }
      opened.lease = lease
      const { reader, snapshot } = lease, first = await reader.frame(0, signal), { topology, ...header } = reader.header
      this.tell({ type: 'opened', id, header, progress: reader.progress, snapshot, grown: lease.grown })
      await this.frame(id, 0, first, signal, topology)
      this.follow(id, opened, lease)
    } catch (error) {
      if (signal.aborted) return
      this.close(id)
      this.fail(id, undefined, error)
    }
  }

  private async look(id: number, opened: Opened, lease: TrajectoryLease): Promise<void> {
    try { await lease.check() } catch (error) {
      // An unreachable Machine says nothing about the file. The next read or check will.
      if (opened.lifetime.signal.aborted || interrupted(error)) return
      this.close(id)
      this.fail(id, undefined, error)
    }
  }

  private follow(id: number, opened: Opened, lease: TrajectoryLease): void {
    const { reader } = lease
    let timer: ReturnType<typeof setTimeout> | undefined, sent = reader.progress
    const send = (): void => {
      timer = undefined
      const { failure, indexedFrames } = sent = reader.progress
      // The first missing frame says why reading stopped. After a lost connection the page asks for the trajectory again.
      if (failure === undefined) this.tell({ type: 'progress', id, progress: sent })
      else reader.frame(indexedFrames, opened.lifetime.signal).catch((error: unknown) => {
        if (opened.lifetime.signal.aborted) return
        if (!interrupted(error)) { this.tell({ type: 'progress', id, progress: sent }); return }
        this.close(id)
        this.fail(id, undefined, error)
      })
    }
    const offs = [reader.onProgress(() => { timer ??= setTimeout(send, PROGRESS_MS) }), lease.onGrown(() => { this.tell({ type: 'grown', id }) })]
    opened.unfollow = () => { for (const off of offs) off(); clearTimeout(timer) }
    // Something may have been read while the first frame was on its way.
    if (opened.lifetime.signal.aborted) opened.unfollow()
    else send()
  }

  private async send(id: number, opened: Opened, request: number, index: number): Promise<void> {
    if (opened.lease === undefined || opened.requests.has(request)) return
    if (opened.requests.size >= MAX_REQUESTS) { this.tell({ type: 'failed', id, request, code: 'busy', message: 'Too many frames were asked for at once.' }); return }
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, opened.lifetime.signal])
    opened.requests.set(request, controller)
    try {
      await this.frame(id, request, await opened.lease.reader.frame(index, signal), signal)
    } catch (error) {
      if (!signal.aborted) this.fail(id, request, error)
    } finally { opened.requests.delete(request) }
  }

  private async frame(id: number, request: number, frame: Frame, signal: AbortSignal, topology?: TrajectoryHeader['topology']): Promise<void> {
    while (this.socket.bufferedAmount > MAX_BUFFERED && !signal.aborted) await new Promise<void>(resolve => { this.drained.add(resolve) })
    if (signal.aborted || this.socket.readyState !== WebSocket.OPEN) return
    const whole = topology === undefined ? frame : { ...frame, topology }
    const body = frame.positions.length <= EXACT_ATOMS * 3 ? encodeFrame(whole, 'exact') : quantized(whole)
    const prefix = Buffer.alloc(FRAME_PREFIX)
    prefix.writeUInt32LE(id, 0)
    prefix.writeUInt32LE(request, 4)
    // Two fragments of one message, so a large frame is not copied again.
    this.socket.send(prefix, { binary: true, fin: false })
    this.socket.send(body, { binary: true, fin: true }, () => { this.wake() })
  }

  private wake(): void {
    const waiting = [...this.drained]
    this.drained.clear()
    for (const resume of waiting) resume()
  }

  private close(id: number): void {
    const opened = this.open.get(id)
    if (opened === undefined) return
    this.open.delete(id)
    opened.lifetime.abort()
    opened.unfollow?.()
    opened.lease?.release()
  }

  private fail(id: number, request: number | undefined, error: unknown): void {
    const known = describeTrajectoryFailure(error)
    if (known === undefined) this.warn(error)
    this.tell({ type: 'failed', id, ...(request === undefined ? {} : { request }), ...known ?? { code: 'unreadable', message: 'The Host could not read this trajectory.' } })
  }

  private tell(news: TrajectoryNews): void { if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(news)) }
}

function quantized(frame: Frame): Uint8Array {
  // Coordinates that are not finite have no place on the 16-bit grid.
  try { return encodeFrame(frame, 'quantized') } catch (error) {
    if (error instanceof RangeError) return encodeFrame(frame, 'exact')
    throw error
  }
}
