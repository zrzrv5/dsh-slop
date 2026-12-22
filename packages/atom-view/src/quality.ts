/** Chooses how much work a moving frame may cost from how long recent ones took. */
import type { Quality } from '@dsh-slop/workbench-contract'

export interface Tier {
  /** Resolution relative to the canvas. */
  readonly scale: number
  /** Occlusion samples per pixel, and its resolution relative to `scale`. None at all selects the simple shading, which draws atoms in one pass. */
  readonly taps: number
  readonly occlusionScale: number
}

/** From best to cheapest. A canvas starts one step below the best, which M-series and recent phone GPUs hold. */
const SHADED: readonly Tier[] = [
  { scale: 1, taps: 12, occlusionScale: 1 },
  { scale: 1, taps: 10, occlusionScale: 0.5 },
  { scale: 0.75, taps: 8, occlusionScale: 0.5 },
  { scale: 0.6, taps: 7, occlusionScale: 0.5 },
  { scale: 0.45, taps: 6, occlusionScale: 0.5 },
]
/** Simple shading, in canvas pixels per CSS pixel. */
const SIMPLE: readonly number[] = [1, 0.6]
const LAST = SHADED.length + SIMPLE.length - 1
const START = 1
const STILL: Tier = { scale: 1, taps: 16, occlusionScale: 1 }

const simple = (perCssPixel: number, devicePixelRatio: number): Tier => ({ scale: Math.min(1, perCssPixel / devicePixelRatio), taps: 0, occlusionScale: 1 })
export const isSimple = (tier: Tier): boolean => tier.taps === 0

/**
 * A tier is too expensive when frames come further apart than this and the GPU was busy for most of that time.
 * GPU time alone misleads: a lightly loaded GPU lowers its clock and takes most of a frame while missing none.
 */
const LATE_MS = 21
const BUSY = 0.75
/** So slow that waiting for more evidence would itself be felt. */
const SEVERE_MS = LATE_MS * 3
/** Longest time a still picture may spend sharpening. */
const SHARPEN_BUDGET_MS = 700
const SAMPLES = 16
/** Moving frames to wait before a tier is tried that has failed this many times. After that it is left alone, so the picture does not keep changing. */
const PATIENCE = [45, 360, 2880]
const WINDOW = 9

const median = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0

export class Governor {
  private level = START
  /** The latest moving frames at this level. Their median ignores one long frame, such as the first, which compiles shaders. */
  private intervals: number[] = []
  private busy: number[] = []
  private seen = 0
  private failures: number[] = []
  private stillMs = 0
  /** Milliseconds between recent moving frames. */
  pace = 0

  moving(quality: Quality, devicePixelRatio: number): Tier {
    if (quality === 'high') return SHADED[0]!
    if (quality === 'fast') return simple(1, devicePixelRatio)
    return SHADED[this.level] ?? simple(SIMPLE[this.level - SHADED.length]!, devicePixelRatio)
  }

  still(quality: Quality, devicePixelRatio: number): { tier: Tier; samples: number } {
    if (quality === 'fast') return { tier: simple(1, devicePixelRatio), samples: 1 }
    if (quality === 'high') return { tier: STILL, samples: SAMPLES * 2 }
    // The shading stays the same when the picture comes to rest; only its edges get finer.
    const tier = this.level < SHADED.length ? STILL : simple(devicePixelRatio, devicePixelRatio)
    return { tier, samples: this.stillMs === 0 ? SAMPLES : Math.max(1, Math.min(SAMPLES, Math.floor(SHARPEN_BUDGET_MS / this.stillMs))) }
  }

  recordStill(gpuMs: number): void { this.stillMs = this.stillMs === 0 ? gpuMs : this.stillMs * 0.7 + gpuMs * 0.3 }

  /** One finished moving frame: GPU time, and time since the moving frame before it. */
  recordMoving(gpuMs: number, interval: number): void {
    // The first frame after a pause says nothing about pace, unless drawing it took that long.
    if (interval > 400 && gpuMs < interval * BUSY) return
    this.intervals = [...this.intervals, interval].slice(-WINDOW)
    this.busy = [...this.busy, gpuMs].slice(-WINDOW)
    this.seen++
    const pace = this.pace = median(this.intervals), gpu = median(this.busy), late = pace > LATE_MS && gpu > pace * BUSY
    if (late && this.level < LAST && (this.seen >= WINDOW || (this.seen >= 3 && gpu > SEVERE_MS))) {
      const next = gpu > SEVERE_MS ? Math.max(SHADED.length, this.level + 1) : this.level + (pace > LATE_MS * 2 ? 2 : 1)
      for (let level = this.level; level < Math.min(next, LAST); level++) this.failures[level] = (this.failures[level] ?? 0) + 1
      this.change(next)
    } else if (!late && this.level > 0 && this.seen >= (PATIENCE[this.failures[this.level - 1] ?? 0] ?? Infinity)) this.change(this.level - 1)
  }

  /** The scene changed enough that earlier timings say little. */
  reset(): void { this.failures = []; this.change(START) }

  private change(level: number): void {
    this.level = Math.max(0, Math.min(LAST, level))
    this.intervals = []
    this.busy = []
    this.seen = 0
    this.stillMs = 0
  }
}
