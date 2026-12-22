import type { Frame } from '@dsh-slop/workbench-contract'

export function frameBytes(frame: Frame): number {
  return 256 + frame.positions.byteLength + (frame.topology === undefined ? 0 : frame.topology.types.byteLength + (frame.topology.ids?.byteLength ?? 0))
}

/** Frames around the playhead, bounded by bytes. The frame being drawn is never dropped. */
export class FrameCache {
  readonly #frames = new Map<number, Frame>()
  #bytes = 0
  constructor(readonly maxBytes: number) {}

  get bytes(): number { return this.#bytes }
  get size(): number { return this.#frames.size }
  get(index: number): Frame | undefined { return this.#frames.get(index) }
  has(index: number): boolean { return this.#frames.has(index) }

  /** Frames that fit ahead of the playhead while leaving room for some behind it. */
  window(sample: Frame): number { return Math.max(1, Math.min(120, Math.floor(this.maxBytes * 0.6 / frameBytes(sample)))) }

  put(index: number, frame: Frame, keep: { readonly playhead: number; readonly shown: number | undefined; readonly loopLength?: number | undefined }): void {
    this.#remove(index)
    this.#frames.set(index, frame)
    this.#bytes += frameBytes(frame)
    while (this.#bytes > this.maxBytes && this.#frames.size > 1) {
      let worst: number | undefined, worstCost = -1
      for (const candidate of this.#frames.keys()) {
        if (candidate === keep.shown || candidate === keep.playhead) continue
        const cost = distance(candidate, keep.playhead, keep.loopLength)
        if (cost > worstCost) { worst = candidate; worstCost = cost }
      }
      if (worst === undefined) return
      this.#remove(worst)
    }
  }

  /** Largest held index in `(after, upTo]`. */
  latest(after: number, upTo: number): number | undefined {
    let best: number | undefined
    for (const index of this.#frames.keys()) if (index > after && index <= upTo && (best === undefined || index > best)) best = index
    return best
  }

  nearest(target: number): number | undefined {
    let best: number | undefined
    for (const index of this.#frames.keys()) if (best === undefined || Math.abs(index - target) < Math.abs(best - target)) best = index
    return best
  }

  /** Inclusive runs of held frames, in order. */
  ranges(): [number, number][] {
    const out: [number, number][] = []
    for (const index of [...this.#frames.keys()].sort((a, b) => a - b)) {
      const last = out.at(-1)
      if (last !== undefined && index === last[1] + 1) last[1] = index
      else out.push([index, index])
    }
    return out
  }

  clear(): void { this.#frames.clear(); this.#bytes = 0 }

  #remove(index: number): void {
    const frame = this.#frames.get(index)
    if (frame === undefined) return
    this.#frames.delete(index)
    this.#bytes -= frameBytes(frame)
  }
}

/** Frames behind the playhead cost double, so playback keeps more of what comes next. */
function distance(index: number, playhead: number, loopLength: number | undefined): number {
  if (index >= playhead) return index - playhead
  const behind = (playhead - index) * 2
  return loopLength === undefined ? behind : Math.min(behind, loopLength - playhead + index)
}
