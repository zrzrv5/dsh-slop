/** Chooses how much work a moving frame may cost from how long recent ones took. */
import type { Quality } from '@dsh-slop/workbench-contract'

export interface Tier {
  /** Resolution relative to the canvas. */
  readonly scale: number
  /** Occlusion samples per pixel, and its resolution relative to `scale`. */
  readonly taps: number
  readonly occlusionScale: number
}

/** From best to cheapest. A canvas starts one step below the best, which M-series and recent phone GPUs hold. */
const TIERS: readonly Tier[] = [
  { scale: 1, taps: 12, occlusionScale: 1 },
  { scale: 1, taps: 10, occlusionScale: 0.5 },
  { scale: 0.75, taps: 8, occlusionScale: 0.5 },
  { scale: 0.6, taps: 7, occlusionScale: 0.5 },
  { scale: 0.45, taps: 6, occlusionScale: 0.5 },
]
const STILL: Tier = { scale: 1, taps: 16, occlusionScale: 1 }

/**
 * A tier is too expensive when frames come further apart than this and the GPU was busy for most of that time.
 * GPU time alone misleads: a lightly loaded GPU lowers its clock and takes most of a frame while missing none.
 */
const LATE_MS = 21
const BUSY = 0.75
/** Longest time a still picture may spend sharpening. */
const SHARPEN_BUDGET_MS = 700
const SAMPLES = 16

export class Governor {
  private level = 1
  private interval = 0
  private gpu = 0
  private seen = 0
  /** Frames to stay before trying a better tier; doubles whenever that attempt fails. */
  private patience = 45
  private trying = false
  private stillMs = 0

  moving(quality: Quality, devicePixelRatio: number): Tier {
    if (quality === 'high') return TIERS[0]!
    if (quality === 'fast') return { scale: Math.min(1, 1 / devicePixelRatio), taps: 6, occlusionScale: 0.5 }
    return TIERS[this.level]!
  }

  still(quality: Quality, devicePixelRatio: number): { tier: Tier; samples: number } {
    if (quality === 'fast') return { tier: this.moving(quality, devicePixelRatio), samples: 1 }
    if (quality === 'high') return { tier: STILL, samples: SAMPLES * 2 }
    return { tier: STILL, samples: this.stillMs === 0 ? SAMPLES : Math.max(2, Math.min(SAMPLES, Math.floor(SHARPEN_BUDGET_MS / this.stillMs))) }
  }

  recordStill(gpuMs: number): void { this.stillMs = this.stillMs === 0 ? gpuMs : this.stillMs * 0.7 + gpuMs * 0.3 }

  /** One finished moving frame: GPU time, and time since the moving frame before it. */
  recordMoving(gpuMs: number, interval: number): void {
    // The first frame after a pause says nothing about pace.
    if (interval > 400) return
    const weight = this.seen === 0 ? 1 : 0.2
    this.interval += (interval - this.interval) * weight
    this.gpu += (gpuMs - this.gpu) * weight
    this.seen++
    const busy = this.gpu > this.interval * BUSY
    if (this.seen >= 8 && this.interval > LATE_MS && busy) {
      if (this.trying) this.patience = Math.min(2880, this.patience * 2)
      this.change(this.interval > LATE_MS * 2 ? 2 : 1, false)
    } else if (this.seen >= this.patience && this.level > 0 && (this.interval < LATE_MS || !busy)) this.change(-1, true)
  }

  /** The scene changed enough that earlier timings say little. */
  reset(): void { this.level = 1; this.seen = 0; this.patience = 45; this.trying = false; this.stillMs = 0 }

  private change(by: number, trying: boolean): void {
    this.level = Math.max(0, Math.min(TIERS.length - 1, this.level + by))
    this.trying = trying
    this.seen = 0
  }
}
