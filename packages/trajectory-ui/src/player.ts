import type { Frame, TrajectoryClient, TrajectoryProgress } from '@dsh-slop/workbench-contract'
import { FrameCache } from './frame-cache.ts'

export interface PlayerSnapshot {
  /** Frame the playhead is on. */
  readonly target: number
  /** Frame to draw. Differs from `target` while a frame is still on its way. */
  readonly frame: Frame | undefined
  readonly waiting: boolean
  readonly playing: boolean
  readonly fps: number
  readonly loop: boolean
  /** Frames drawn per second, only while that is clearly below `fps`. */
  readonly rate: number | undefined
  /** Index of a frame that could not be read. */
  readonly failed: number | undefined
  readonly progress: TrajectoryProgress
  readonly link: 'live' | 'lost'
  /** Frames that still work without a connection. Only filled while `link` is `lost`. */
  readonly held: readonly (readonly [number, number])[]
}

export interface PlayerOptions {
  readonly maxBytes?: number
  readonly maxRequests?: number
  readonly fps?: number
  readonly loop?: boolean
  readonly startFrame?: number
  readonly now?: () => number
  readonly schedule?: (callback: () => void) => number
  readonly cancel?: (handle: number) => void
}

/** Nothing more will be indexed, whether the end was reached or reading stopped early. */
const settled = (progress: TrajectoryProgress): boolean => progress.complete || progress.failure !== undefined

/** Frames per second on offer. */
export const SPEEDS: readonly number[] = [1, 2, 5, 10, 15, 24, 30, 60]

const AHEAD = 12, BEHIND = 4
/** Longest step the clock takes at once, so returning to a hidden tab does not jump. */
const MAX_TICK = 250

/**
 * Owns the playhead: which frame is wanted, which is drawn, and what to fetch next.
 * The clock never waits for data. When frames arrive too slowly it asks for every n-th one instead.
 */
export class TrajectoryPlayer {
  readonly client: TrajectoryClient
  readonly #cache: FrameCache
  readonly #maxRequests: number
  readonly #now: () => number
  readonly #schedule: (callback: () => void) => number
  readonly #cancel: (handle: number) => void
  readonly #listeners = new Set<() => void>()
  readonly #requests = new Map<number, AbortController>()
  readonly #failed = new Set<number>()
  readonly #unsubscribe: (() => void)[]
  #snapshot: PlayerSnapshot
  #head: number
  /** A start frame that is not indexed yet; reached later unless someone moves the playhead first. */
  #goal: number | undefined
  #scrubbing = false
  #tick: number | undefined
  #tickAt = 0
  #latency = 0
  #failuresInRow = 0
  #drawn: number[] = []
  #playingSince = 0
  #disposed = false

  constructor(client: TrajectoryClient, options: PlayerOptions = {}) {
    this.client = client
    this.#cache = new FrameCache(options.maxBytes ?? 192 * 1024 * 1024)
    this.#maxRequests = options.maxRequests ?? 4
    this.#now = options.now ?? (() => performance.now())
    this.#schedule = options.schedule ?? (callback => requestAnimationFrame(callback))
    this.#cancel = options.cancel ?? (handle => { cancelAnimationFrame(handle) })
    const progress = client.progress
    this.#head = Math.max(0, Math.min(options.startFrame ?? 0, progress.indexedFrames - 1))
    if (!settled(progress) && (options.startFrame ?? 0) > this.#head) this.#goal = options.startFrame
    this.#snapshot = {
      target: this.#head, frame: undefined, waiting: true, playing: false, fps: options.fps ?? 15, loop: options.loop ?? true,
      rate: undefined, failed: undefined, progress, link: client.link, held: [],
    }
    this.#unsubscribe = [client.onProgress(value => { this.#onProgress(value) }), client.onLink(value => { this.#onLink(value) })]
    this.#pump()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  readonly getSnapshot = (): PlayerSnapshot => this.#snapshot
  /** The frame asked for, also while it is not indexed yet. */
  get destination(): number { return this.#goal ?? this.#snapshot.target }

  play(): void {
    if (this.#disposed || this.#snapshot.playing || this.#last() < 1) return
    if (settled(this.#snapshot.progress) && this.#snapshot.target >= this.#last()) this.#head = 0
    this.#goal = undefined
    this.#scrubbing = false
    this.#failuresInRow = 0
    this.#tickAt = this.#playingSince = this.#now()
    this.#drawn = []
    this.#emit({ playing: true, target: Math.floor(this.#head), failed: undefined })
    this.#tick = this.#schedule(this.#onTick)
    this.#pump()
  }

  pause(): void {
    if (!this.#snapshot.playing) return
    this.#stopClock()
    // Stay on the picture that is up, so the numbers beside it are its own.
    const target = this.#snapshot.frame?.index ?? this.#snapshot.target
    this.#head = target
    this.#emit({ playing: false, rate: undefined, target, waiting: this.#snapshot.frame === undefined })
    this.#dropRequests()
    this.#pump()
  }

  toggle(): void { if (this.#snapshot.playing) this.pause(); else this.play() }

  /** Move the playhead. While `scrubbing`, one request runs at a time and only the newest target follows it. */
  seek(index: number, options: { readonly scrubbing?: boolean } = {}): void {
    if (this.#disposed || !Number.isFinite(index)) return
    this.#stopClock()
    this.#goal = undefined
    this.#scrubbing = options.scrubbing === true
    const target = Math.max(0, Math.min(Math.round(index), this.#last()))
    this.#head = target
    this.#emit({ playing: false, rate: undefined, target, failed: this.#failed.has(target) ? target : undefined })
    this.#dropRequests()
    this.#drawForTarget()
    this.#pump()
  }

  /** Step by frames, wrapping at the ends when looping. */
  step(delta: number): void {
    const { target, loop, progress } = this.#snapshot
    const count = this.#last() + 1, next = target + delta
    this.seek(loop && settled(progress) ? ((next % count) + count) % count : next)
  }

  setFps(fps: number): void {
    this.#drawn = []
    this.#playingSince = this.#now()
    this.#emit({ fps, rate: undefined })
  }
  setLoop(loop: boolean): void { this.#emit({ loop }) }

  retry(): void {
    this.#failed.clear()
    this.#failuresInRow = 0
    this.#emit({ failed: undefined })
    this.#dropRequests()
    this.#pump()
  }

  /** Stops the clock and requests. The client belongs to the caller and stays open. */
  dispose(): void {
    if (this.#disposed) return
    this.#stopClock()
    this.#disposed = true
    for (const off of this.#unsubscribe) off()
    for (const controller of this.#requests.values()) controller.abort()
    this.#requests.clear()
    this.#listeners.clear()
    this.#cache.clear()
  }

  #last(): number { return Math.max(0, this.#snapshot.progress.indexedFrames - 1) }

  #emit(patch: Partial<PlayerSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch }
    for (const listener of this.#listeners) listener()
  }

  #stopClock(): void {
    if (this.#tick !== undefined) this.#cancel(this.#tick)
    this.#tick = undefined
  }

  readonly #onTick = (): void => {
    if (this.#disposed || !this.#snapshot.playing) return
    const now = this.#now(), { fps, loop, progress, link } = this.#snapshot
    this.#head += Math.min(now - this.#tickAt, MAX_TICK) * fps / 1000
    this.#tickAt = now
    const count = progress.indexedFrames
    let wrapped = false
    if (this.#head >= count) {
      if (!settled(progress)) this.#head = count - 1
      else if (loop) { this.#head %= count; wrapped = true }
      else { this.seek(count - 1); return }
    }
    const target = Math.floor(this.#head), shown = this.#snapshot.frame?.index ?? -1
    const next = this.#cache.latest(wrapped || shown > target ? -1 : shown, target)
    // Without a connection, stop once no held frame lies ahead of the picture.
    if (link === 'lost' && next === undefined && this.#cache.latest(shown, count) === undefined) { this.pause(); return }
    const patch: Partial<PlayerSnapshot> = { target, rate: this.#rate(now, next !== undefined) }
    if (next !== undefined) this.#draw(next, patch)
    else if (target !== this.#snapshot.target || patch.rate !== this.#snapshot.rate) this.#emit({ ...patch, waiting: target !== shown })
    this.#pump()
    this.#tick = this.#schedule(this.#onTick)
  }

  #rate(now: number, drawing: boolean): number | undefined {
    if (drawing) this.#drawn.push(now)
    while (this.#drawn.length > 0 && now - this.#drawn[0]! > 2000) this.#drawn.shift()
    if (now - this.#playingSince < 2000) return undefined
    const rate = Math.round(this.#drawn.length / 2)
    return rate < this.#snapshot.fps * 0.8 ? rate : undefined
  }

  #draw(index: number, patch: Partial<PlayerSnapshot> = {}): void {
    const frame = this.#cache.get(index)
    if (frame === undefined) return
    this.#emit({ ...patch, frame, waiting: index !== (patch.target ?? this.#snapshot.target) })
  }

  /** Paused or scrubbing: the target itself, or while scrubbing the closest frame at hand. */
  #drawForTarget(): void {
    const { target, frame } = this.#snapshot
    const best = this.#cache.has(target) ? target : this.#scrubbing ? this.#cache.nearest(target) : undefined
    if (best !== undefined && (frame === undefined || best === target || Math.abs(best - target) < Math.abs(frame.index - target))) this.#draw(best)
    else this.#emit({ waiting: frame?.index !== target })
  }

  #dropRequests(): void {
    const { target } = this.#snapshot
    // One request may finish while scrubbing; otherwise a slow link would never show anything.
    let carrier = this.#scrubbing
    for (const [index, controller] of this.#requests) {
      if (carrier) { carrier = false; continue }
      if (!this.#scrubbing && index >= target - BEHIND && index <= target + AHEAD) continue
      controller.abort()
      this.#requests.delete(index)
    }
    // The frame asked for goes before neighbours that are only being prepared.
    if (this.#cache.has(target) || this.#requests.has(target) || this.#requests.size < this.#maxRequests) return
    const [index, controller] = [...this.#requests].reduce((far, item) => Math.abs(item[0] - target) > Math.abs(far[0] - target) ? item : far)
    controller.abort()
    this.#requests.delete(index)
  }

  #pump(): void {
    if (this.#disposed || this.#snapshot.link === 'lost') return
    const limit = this.#scrubbing ? 1 : this.#maxRequests
    while (this.#requests.size < limit) {
      const index = this.#nextWanted()
      if (index === undefined) return
      this.#request(index)
    }
  }

  #nextWanted(): number | undefined {
    const { target, playing, loop, progress, frame } = this.#snapshot, count = progress.indexedFrames
    const wanted = (index: number): boolean => index >= 0 && index < count && !this.#cache.has(index) && !this.#requests.has(index) && !this.#failed.has(index)
    if (!playing || frame === undefined) {
      if (wanted(target)) return target
      if (this.#scrubbing || frame === undefined) return undefined
      const window = Math.min(AHEAD, this.#cache.window(frame))
      for (let i = 1; i <= window; i++) {
        if (wanted(target + i)) return target + i
        if (i <= BEHIND && wanted(target - i)) return target - i
      }
      return undefined
    }
    const { stride, lead } = this.#pace(), end = target + lead + this.#cache.window(frame)
    // Multiples of the stride, so a second pass over the loop finds the same frames held.
    for (let i = Math.ceil((target + lead) / stride) * stride; i <= end; i += stride) {
      if (i < count) { if (wanted(i)) return i }
      else if (loop && settled(progress) && wanted((i - count) % count)) return (i - count) % count
    }
    return undefined
  }

  /** How many frames to skip between requests, and how far ahead they must start to arrive on time. */
  #pace(): { readonly stride: number; readonly lead: number } {
    const perSecond = this.#latency === 0 ? Infinity : this.#maxRequests * 1000 / this.#latency
    const stride = Math.max(1, Math.ceil(this.#snapshot.fps / perSecond))
    return { stride, lead: stride === 1 ? 1 : Math.ceil(this.#latency * this.#snapshot.fps / 1000) }
  }

  #request(index: number): void {
    const controller = new AbortController(), startedAt = this.#now()
    this.#requests.set(index, controller)
    this.client.frame(index, controller.signal).then(
      frame => { if (!controller.signal.aborted) this.#onFrame(index, frame, this.#now() - startedAt) },
      () => { if (!controller.signal.aborted) this.#onFailure(index) },
    )
  }

  #onFrame(index: number, frame: Frame, took: number): void {
    this.#requests.delete(index)
    this.#failuresInRow = 0
    this.#latency = this.#latency === 0 ? took : this.#latency * 0.7 + took * 0.3
    const { playing, loop, progress, target } = this.#snapshot
    this.#cache.put(index, frame, { playhead: target, shown: this.#snapshot.frame?.index, loopLength: loop && settled(progress) ? progress.indexedFrames : undefined })
    if (this.#snapshot.frame === undefined) this.#draw(index)
    else if (!playing) this.#drawForTarget()
    this.#pump()
  }

  #onFailure(index: number): void {
    this.#requests.delete(index)
    // A dropped connection is reported once, by the link; the frame is asked for again when it returns.
    if (this.client.link === 'lost') return
    this.#failed.add(index)
    this.#failuresInRow += 1
    if (this.#snapshot.playing && this.#failuresInRow >= 3) { this.pause(); this.#emit({ failed: index }) }
    else if (!this.#snapshot.playing && index === this.#snapshot.target) this.#emit({ failed: index })
    this.#pump()
  }

  #onProgress(progress: TrajectoryProgress): void {
    this.#emit({ progress })
    if (this.#goal !== undefined && (settled(progress) || progress.indexedFrames > this.#goal)) this.seek(this.#goal)
    else if (settled(progress) && this.#snapshot.target > this.#last()) this.seek(this.#last())
    else this.#pump()
  }

  #onLink(link: 'live' | 'lost'): void {
    this.#emit({ link, held: link === 'lost' ? this.#cache.ranges() : [] })
    this.#pump()
  }
}
