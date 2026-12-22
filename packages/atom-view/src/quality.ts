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

/** Leaves room in a 60 Hz frame for the page and the compositor. */
const TOO_SLOW_MS = 12
const COMFORTABLE_MS = 6
/** Longest time a still picture may spend sharpening. */
const SHARPEN_BUDGET_MS = 700
const SAMPLES = 16

export class Governor {
  private level = 1
  private average = 0
  private seen = 0
  /** Frames to stay before trying a better tier; doubles whenever that attempt fails. */
  private patience = 45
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

  /** `ms` is how long the GPU took to finish one frame of the given kind. */
  record(kind: 'moving' | 'still', ms: number): void {
    if (kind === 'still') { this.stillMs = this.stillMs === 0 ? ms : this.stillMs * 0.7 + ms * 0.3; return }
    this.average = this.seen === 0 ? ms : this.average * 0.8 + ms * 0.2
    this.seen++
    if (this.seen >= 6 && this.average > TOO_SLOW_MS && this.level < TIERS.length - 1) {
      if (this.improved) this.patience = Math.min(1440, this.patience * 2)
      this.change(this.average > TOO_SLOW_MS * 2 ? 2 : 1, false)
    } else if (this.seen >= this.patience && this.average < COMFORTABLE_MS && this.level > 0) this.change(-1, true)
  }

  /** The scene or canvas changed enough that earlier timings say little. */
  reset(): void { this.level = 1; this.seen = 0; this.patience = 45; this.improved = false; this.stillMs = 0 }

  private improved = false
  private change(by: number, improved: boolean): void {
    this.level = Math.max(0, Math.min(TIERS.length - 1, this.level + by))
    this.improved = improved
    this.seen = 0
  }
}
