import { describe, expect, it } from 'vitest'
import { TrajectoryPlayer, type PlayerOptions } from '../src/player.ts'
import { flush, manualClient } from './support.ts'

/** A player on a clock that the test moves. */
function setup(frames: number, options: PlayerOptions = {}, latency = 0) {
  const source = manualClient(frames)
  let now = 0, tick: (() => void) | undefined
  const due: { at: number; index: number }[] = [], seen = new Set<number>()
  const player = new TrajectoryPlayer(source.client, { now: () => now, schedule: callback => { tick = callback; return 1 }, cancel: () => { tick = undefined }, ...options })
  const shown: number[] = []
  player.subscribe(() => { const { frame } = player.getSnapshot(); if (frame !== undefined && frame.index !== shown.at(-1)) shown.push(frame.index) })
  /** Runs the clock at 60 Hz with every frame taking `latency` to arrive. */
  const run = async (milliseconds: number): Promise<void> => {
    for (const end = now + milliseconds; now < end;) {
      now += 1000 / 60
      for (const index of source.open()) if (!seen.has(index)) { seen.add(index); due.push({ at: now + latency, index }) }
      for (const item of due.splice(0)) if (item.at <= now) { seen.delete(item.index); await source.deliver(item.index) } else due.push(item)
      const callback = tick
      tick = undefined
      callback?.()
      await flush()
    }
  }
  return { ...source, source, player, shown, run, state: () => player.getSnapshot() }
}

describe('playing', () => {
  it('shows every frame in order when frames arrive in time', async () => {
    const { player, run, shown, state } = setup(60, { fps: 10, loop: false })
    await run(200)
    player.play()
    await run(3000)
    expect(shown.slice(0, 25)).toEqual(Array.from({ length: 25 }, (_, i) => i))
    expect(state().rate).toBeUndefined()
  })

  it('keeps time on a slow link by skipping frames, and says so', async () => {
    const { player, run, shown, state } = setup(3000, { fps: 30, maxRequests: 4 }, 500)
    await run(1200)
    player.play()
    await run(8000)
    expect(state().target).toBeGreaterThan(200)
    expect(state().target - state().frame!.index).toBeLessThan(30)
    expect(shown.length).toBeGreaterThan(15)
    expect(state().rate).toBeLessThan(24)
  })

  it('returns to the start when looping, and stops at the end when not', async () => {
    const looping = setup(10, { fps: 10 }), single = setup(10, { fps: 10, loop: false })
    for (const { player, run } of [looping, single]) { await run(200); player.play(); await run(1400) }
    expect(looping.state()).toMatchObject({ playing: true })
    expect(looping.shown.slice(9, 12)).toEqual([9, 0, 1])
    expect(single.state()).toMatchObject({ playing: false, target: 9 })
    single.player.play()
    expect(single.state().target).toBe(0)
  })

  it('waits at the last indexed frame while the file is still being read', async () => {
    const { player, run, state, progress } = setup(10, { fps: 10 })
    progress({ complete: false, indexedFrames: 5 })
    await run(200)
    player.play()
    await run(2000)
    expect(state()).toMatchObject({ playing: true, target: 4 })
    progress({ indexedFrames: 10 })
    await run(300)
    expect(state().target).toBeGreaterThan(4)
  })

  it('stops after repeated failures instead of running past them', async () => {
    const { player, run, state, open, reject } = setup(100, { fps: 10 })
    await run(100)
    player.play()
    for (let i = 0; i < 40 && state().playing; i++) { for (const index of open()) await reject(index); await run(17) }
    expect(state().playing).toBe(false)
    expect(state().failed).toBeDefined()
  })
})

describe('moving the playhead', () => {
  it('keeps one request while scrubbing and then goes to the newest place', async () => {
    const { player, asked, open, deliver, state } = setup(1000)
    await deliver(0)
    player.seek(100, { scrubbing: true })
    const before = asked.length
    for (let i = 101; i <= 400; i++) player.seek(i, { scrubbing: true })
    expect(asked.length - before).toBeLessThanOrEqual(1)
    expect(open()).toHaveLength(1)
    await deliver(open()[0]!)
    expect(open()).toEqual([400])
    await deliver(400)
    expect(state()).toMatchObject({ target: 400, waiting: false, frame: { index: 400 } })
  })

  it('drops requests that a jump made useless', async () => {
    const { player, aborted, open, deliver } = setup(1000)
    await deliver(0)
    expect(open()).toEqual([1, 2, 3, 4])
    player.seek(500)
    expect(aborted).toEqual([1, 2, 3, 4])
    expect(open()[0]).toBe(500)
  })

  it('steps past the ends only when looping', async () => {
    const { player, state } = setup(10)
    player.step(-1)
    expect(state().target).toBe(9)
    player.setLoop(false)
    player.step(1)
    expect(state().target).toBe(9)
  })

  it('reaches a start frame once it is indexed, unless someone moved first', () => {
    for (const moved of [false, true]) {
      const source = manualClient(5)
      source.progress({ complete: false })
      const player = new TrajectoryPlayer(source.client, { startFrame: 40 })
      if (moved) player.seek(2)
      source.progress({ indexedFrames: 30 })
      source.progress({ indexedFrames: 50 })
      expect(player.getSnapshot().target).toBe(moved ? 2 : 40)
    }
  })
})

describe('memory, failures and the connection', () => {
  it('keeps the held frames within the byte limit', async () => {
    const bytes = 1200 + 256, { player, deliver, open, source } = setup(1000, { maxBytes: bytes * 10 })
    for (let i = 0; i < 300; i += 3) { player.seek(i); for (const index of open()) await deliver(index) }
    source.link('lost')
    const held = player.getSnapshot().held.reduce((sum, [from, to]) => sum + to - from + 1, 0)
    expect(held).toBeGreaterThan(0)
    expect(held).toBeLessThanOrEqual(10)
  })

  it('reports a damaged frame and reads it again on request', async () => {
    const { player, deliver, reject, state } = setup(10)
    await deliver(0)
    player.seek(5)
    await reject(5)
    expect(state()).toMatchObject({ failed: 5, frame: { index: 0 } })
    player.retry()
    await deliver(5)
    expect(state()).toMatchObject({ failed: undefined, frame: { index: 5 } })
  })

  it('keeps held frames usable without a connection and resumes after it', async () => {
    const { player, link, open, deliver, state, reject } = setup(100)
    await deliver(0); await deliver(1)
    link('lost')
    for (const index of open()) await reject(index)
    const asked = open().length
    player.seek(1)
    expect(state().frame?.index).toBe(1)
    player.seek(50)
    expect(open()).toHaveLength(asked)
    expect(state()).toMatchObject({ link: 'lost', failed: undefined, waiting: true })
    link('live')
    expect(open()).toContain(50)
  })

  it('treats a reading failure as the end of the file', async () => {
    const { player, progress, state } = setup(200)
    progress({ complete: false, indexedFrames: 80, failure: { source: 'Run.dump.gz', message: 'bad block' } })
    player.step(-1)
    expect(state().target).toBe(79)
  })

  it('asks for nothing after it is disposed', async () => {
    const { player, asked, aborted, progress } = setup(100)
    player.dispose()
    expect(aborted).toEqual([0])
    progress({ indexedFrames: 200 })
    player.seek(5); player.play()
    expect(asked).toEqual([0])
  })
})
