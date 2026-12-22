import { describe, expect, it } from 'vitest'
import { Governor, isSimple, type Tier } from '../src/quality.ts'

/** Milliseconds per frame on a made-up GPU: `fixed` per picture, `pixels` for a full canvas, `shading` extra for the full passes. */
interface Gpu { readonly fixed: number; readonly pixels: number; readonly shading: number }
const cost = ({ fixed, pixels, shading }: Gpu, tier: Tier): number => (isSimple(tier) ? fixed : fixed + shading) + pixels * tier.scale ** 2 * (isSimple(tier) ? 0.2 : 1)

/** Plays frames as fast as this GPU allows, at most 60 a second, and lists every change of tier. */
function play(governor: Governor, gpu: Gpu, frames: number, devicePixelRatio = 1): Tier[] {
  const tiers: Tier[] = []
  for (let i = 0; i < frames; i++) {
    const tier = governor.moving('auto', devicePixelRatio), ms = cost(gpu, tier), last = tiers.at(-1)
    if (last === undefined || last.scale !== tier.scale || last.taps !== tier.taps) tiers.push(tier)
    governor.recordMoving(ms, Math.max(16.7, ms))
  }
  return tiers
}

describe('automatic quality', () => {
  it('reaches the best shading on a fast GPU and stays there', () => {
    const tiers = play(new Governor(), { fixed: 2, pixels: 4, shading: 1 }, 2000)
    expect(tiers).toHaveLength(2)
    expect(tiers.at(-1)).toMatchObject({ scale: 1, taps: 12 })
  })

  it('lowers resolution step by step while a little detail is the only problem', () => {
    const governor = new Governor()
    play(governor, { fixed: 6, pixels: 30, shading: 2 }, 60)
    expect(governor.moving('auto', 1)).toMatchObject({ scale: 0.6, taps: 7 })
  })

  it('leaves out the extra passes within three frames where they take a third of a second', () => {
    const governor = new Governor()
    play(governor, { fixed: 5, pixels: 20, shading: 330 }, 3)
    expect(isSimple(governor.moving('auto', 1))).toBe(true)
  })

  it('also steps down when every frame takes longer than a pause would', () => {
    const governor = new Governor()
    play(governor, { fixed: 40, pixels: 60, shading: 3000 }, 3)
    expect(isSimple(governor.moving('auto', 1))).toBe(true)
  })

  it('stops trying a level that has failed three times', () => {
    const governor = new Governor(), gpu = { fixed: 5, pixels: 20, shading: 330 }
    play(governor, gpu, 6000)
    expect(play(governor, gpu, 20_000)).toHaveLength(1)
  })

  it('keeps its level for frames that arrive slowly but draw quickly, and after a single long one', () => {
    const governor = new Governor()
    for (let i = 0; i < 40; i++) governor.recordMoving(i === 0 ? 900 : 8, 100)
    expect(governor.moving('auto', 1)).toMatchObject({ scale: 1, taps: 10 })
  })

  it('keeps the shading when a slow picture comes to rest', () => {
    const governor = new Governor()
    play(governor, { fixed: 5, pixels: 20, shading: 330 }, 10, 3)
    expect(governor.moving('auto', 3)).toMatchObject({ scale: 1 / 3, taps: 0 })
    expect(governor.still('auto', 3).tier).toMatchObject({ scale: 1, taps: 0 })
  })
})

it('draws one plain pass per CSS pixel when set to fast', () => {
  const governor = new Governor()
  expect(governor.moving('fast', 3)).toMatchObject({ scale: 1 / 3, taps: 0 })
  expect(governor.still('fast', 3)).toEqual({ tier: governor.moving('fast', 3), samples: 1 })
  expect(governor.moving('high', 3)).toMatchObject({ scale: 1, taps: 12 })
})
