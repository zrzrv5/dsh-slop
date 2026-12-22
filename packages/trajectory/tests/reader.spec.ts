import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { unpackError } from '../src/errors.ts'
import { Indexer } from '../src/indexer.ts'
import type { FrameRange, IndexReply } from '../src/protocol.ts'
import { dumpText, memorySource, openAll, random, settled, testOpener } from './helpers.ts'

/** Index bytes in this thread, which makes trying thousands of inputs practical. */
function index(name: string, bytes: Uint8Array, chunk = 65_536): { ranges: FrameRange[]; cut: boolean | undefined } {
  const ranges: FrameRange[] = []
  let cut: boolean | undefined
  const indexer = new Indexer({ kind: 'open', checkpoints: 64 }, (reply: IndexReply) => {
    if (reply.kind === 'failed') throw unpackError(reply.error)
    if (reply.kind === 'batch') { ranges.push(...reply.frames); cut = reply.end?.cut }
  })
  indexer.start({ kind: 'source', name, size: bytes.length })
  for (let at = 0; at < bytes.length; at += chunk) indexer.bytes(bytes.subarray(at, at + chunk), false)
  indexer.bytes(new Uint8Array(0), true)
  return { ranges, cut }
}

describe('random access', () => {
  const text = dumpText({ atoms: 700, frames: 60 })
  it.each([['plain', Buffer.from(text)], ['gzip', gzipSync(text)], ['members', Buffer.concat([gzipSync(text.slice(0, 500_001)), gzipSync(text.slice(500_001))])]])('equals sequential reading: %s', async (_name, bytes) => {
    const sequential = await openAll([memorySource('Run.dump', bytes)])
    // No cached frames and hardly any cached bytes, so that every read starts over.
    const reader = await testOpener({ frameCacheBytes: 0, sourceCacheBytes: 0 })([memorySource('Run.dump', bytes, { chunk: 10_007 })])
    await settled(reader)
    expect(sequential.frames).toHaveLength(60)
    expect(new Set(sequential.frames.map(({ positions }) => positions[0])).size).toBe(60)
    const next = random(11)
    await Promise.all(Array.from({ length: 80 }, async () => {
      const i = Math.floor(next() * 60)
      expect(await reader.frame(i)).toEqual(sequential.frames[i])
    }))
  })

  it('thins checkpoints instead of keeping more of them', async () => {
    const bytes = gzipSync(dumpText({ atoms: 40_000, frames: 12 }), { level: 1 }), kept: number[] = []
    const indexer = new Indexer({ kind: 'open', checkpoints: 4 }, reply => {
      if (reply.kind !== 'batch') return
      for (const entry of reply.checkpoints) {
        if (entry === 'thin') kept.splice(0, Infinity, ...kept.filter((_, i) => i % 2 === 0))
        else kept.push(entry.output)
        expect(kept.length).toBeLessThanOrEqual(4)
      }
    })
    indexer.start({ kind: 'source', name: 'Run.dump.gz', size: bytes.length })
    indexer.bytes(bytes, true)
    expect(kept[0]).toBe(0)
    expect(kept.length).toBeGreaterThan(1)
    expect(kept[1]).toBeGreaterThanOrEqual(4 << 20)
  })
})

describe('cut input', () => {
  const poscar = 'Li S\n1.0\n10 0 0\n0 10 0\n0 0 10\nLi S\n1 2\n'
  const files: Record<string, string> = {
    'Run.dump': dumpText({ atoms: 4, frames: 4 }),
    'Crlf.dump': dumpText({ atoms: 4, frames: 3 }).replaceAll('\n', '\r\n'),
    XDATCAR: poscar + [1, 2, 3].map(i => `Direct configuration= ${i}\n${'0.125 0.25 0.375\n'.repeat(3)}${i === 2 ? poscar : ''}`).join(''),
  }
  it.each(Object.entries(files))('never yields a partial frame of %s', (name, text) => {
    const bytes = Buffer.from(text), whole = index(name, bytes)
    expect(whole.cut).toBe(false)
    let previous = 0
    for (let cut = 1; cut < bytes.length; cut++) {
      let found = 0
      try {
        const { ranges, cut: truncated } = index(name, bytes.subarray(0, cut), 97)
        found = ranges.length
        expect(ranges).toEqual(whole.ranges.slice(0, found))
        for (const { end } of ranges) expect(end).toBeLessThanOrEqual(cut)
        // Anything after the last frame except line ends means that a frame was begun.
        expect(truncated).toBe(text.slice(ranges.at(-1)?.end ?? 0, cut).trim() !== '')
      } catch (error) {
        // Too little text to recognise the format.
        expect((error as Error).message).toContain('unknown format')
        expect(previous).toBe(0)
      }
      expect(found).toBeGreaterThanOrEqual(previous)
      previous = found
    }
    expect(previous).toBe(whole.ranges.length - 1)
  })
  it('does the same for gzip, where the end can also be known to be intact', () => {
    const text = files['Run.dump']!, whole = index('Run.dump', Buffer.from(text)), bytes = gzipSync(text)
    for (let cut = 120; cut < bytes.length; cut++) {
      const { ranges, cut: truncated } = index('Run.dump.gz', bytes.subarray(0, cut), 50)
      expect(truncated).toBe(true)
      expect(ranges).toEqual(whole.ranges.slice(0, ranges.length))
    }
    expect(index('Run.dump.gz', gzipSync(text.trimEnd()))).toMatchObject({ cut: false, ranges: { length: 4 } })
    expect(index('Run.dump', Buffer.from(text.trimEnd()))).toMatchObject({ cut: true, ranges: { length: 3 } })
  })
  it('explains a file without a single complete frame', async () => {
    await expect(openAll([memorySource('Run.dump', files['Run.dump']!.slice(0, 150))])).rejects.toThrow('Run.dump: expected at least one complete frame, but the data ends inside the first one')
    await expect(openAll([memorySource('Run.dump', '')])).rejects.toThrow('Run.dump')
    await expect(openAll([])).rejects.toThrow('at least one source')
  })
})

describe('several sources', () => {
  it('joins restarts, drops repeated steps and reports each', async () => {
    const first = gzipSync(dumpText({ frames: 6 })), second = dumpText({ frames: 5, firstStep: 300, seed: 2 }), third = dumpText({ frames: 2, firstStep: 800, seed: 3 })
    const { reader, progress, frames } = await openAll([memorySource('a.gz', first.subarray(0, -100)), memorySource('b', second), memorySource('empty', ''), memorySource('c', third)])
    expect(frames.map(({ step }) => step)).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900])
    expect(reader.header.sources).toEqual(['a.gz', 'b', 'empty', 'c'])
    expect(progress).toMatchObject({ complete: true, indexedFrames: 10, estimatedFrames: 10, sourceStarts: [5, 8, 8] })
    expect(progress.notices).toEqual([
      { code: 'assumed-units', source: 'a.gz' }, { code: 'truncated', source: 'a.gz', step: 400 },
      { code: 'overlap-skipped', source: 'b', step: 300 }, { code: 'joined', source: 'b', step: 500 }, { code: 'truncated', source: 'empty' }, { code: 'joined', source: 'c', step: 800 },
    ])
  })
  it('refuses to mix formats but keeps what it has', async () => {
    const { progress } = await openAll([memorySource('a', dumpText()), memorySource('b', 'x\n1\n1 0 0\n0 1 0\n0 0 1\nH\n1\nDirect\n0 0 0\n')])
    expect(progress).toMatchObject({ indexedFrames: 5, complete: false, failure: { source: 'b', message: 'b: expected the same format as the sources before it (lammps-dump), found vasp-poscar' } })
  })
})

describe('opening and seeking', () => {
  const gate = (): { open: () => void; opened: Promise<void> } => {
    let open = (): void => {}
    const opened = new Promise<void>(resolve => { open = resolve })
    return { open, opened }
  }

  it('resolves with frame 0 while the rest is still arriving, then serves waiting reads', async () => {
    const rest = gate(), text = dumpText({ atoms: 100, frames: 10 }), source = memorySource('Run.dump', text, { chunk: 8000, beforeChunk: offset => offset >= 16_000 ? rest.opened : undefined })
    const reader = await testOpener()([source])
    expect(reader.progress).toMatchObject({ complete: false, bytesTotal: text.length })
    expect(reader.progress.indexedFrames).toBeGreaterThanOrEqual(1)
    expect((await reader.frame(0)).step).toBe(0)
    const late = reader.frame(9), past = expect(reader.frame(10)).rejects.toThrow(RangeError), aborted = new AbortController(), given = expect(reader.frame(8, aborted.signal)).rejects.toThrow('moved on')
    aborted.abort(new Error('moved on'))
    await given
    const seen: number[] = [], stop = reader.onProgress(({ indexedFrames }) => { seen.push(indexedFrames) })
    rest.open()
    expect((await late).step).toBe(900)
    await past
    await expect(reader.frame(-1)).rejects.toThrow(RangeError)
    await expect(reader.frame(1.5)).rejects.toThrow(RangeError)
    stop()
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(reader.progress).toMatchObject({ complete: true, indexedFrames: 10, estimatedFrames: 10, bytesRead: text.length })
  })

  it('streams a remote source once, and reads again only what the cache has dropped', async () => {
    const bytes = gzipSync(dumpText({ atoms: 2000, frames: 40 })), source = memorySource('Run.dump.gz', bytes, { latency: 77 })
    const reader = await testOpener()([source])
    await settled(reader)
    for (const i of [39, 3, 20]) await reader.frame(i)
    expect(source.streamed()).toBe(bytes.length)
    expect(source.reads).toEqual([])

    const small = memorySource('Run.dump.gz', bytes, { latency: 5 }), other = await testOpener({ sourceCacheBytes: 0, frameCacheBytes: 0 })([small])
    await settled(other)
    await Promise.all([other.frame(39), other.frame(39), other.frame(38)])
    expect(small.streamed()).toBe(bytes.length)
    // Concurrent readers of one block share its transfer.
    expect(small.reads.length).toBeGreaterThan(0)
    expect(new Set(small.reads.map(({ offset }) => offset)).size).toBe(small.reads.length)
  })

  it('lets the newest seek overtake waiting ones and cancels abandoned reads', async () => {
    const plain = memorySource('Run.dump', dumpText({ atoms: 30_000, frames: 12 })), reader = await testOpener({ sourceCacheBytes: 0, frameCacheBytes: 0, decodeThreads: 1 })([plain])
    await settled(reader)
    const order: number[] = [], controller = new AbortController()
    const work = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => reader.frame(i).then(() => { order.push(i) }))
    const abandoned = expect(reader.frame(11, controller.signal)).rejects.toThrow('no longer needed')
    controller.abort(new Error('no longer needed'))
    await Promise.all([...work, abandoned])
    // Six reads start at once; of the four that wait, the last asked for comes first.
    expect(order.indexOf(10)).toBeLessThan(order.indexOf(7))
  })

  it('stays inside its memory limits', async () => {
    const { reader, frames } = await openAll([memorySource('Run.dump', dumpText({ atoms: 1000, frames: 30 }))], {}, { frameCacheBytes: 5 * 13_000 })
    expect(await reader.frame(29)).toBe(frames[29])
    expect(await reader.frame(28)).toBe(frames[28])
    const again = await reader.frame(2)
    expect(again).not.toBe(frames[2])
    expect(again).toEqual(frames[2])
  })

  it('keeps indexed frames after the source fails, and passes its error on', async () => {
    const lost = new Error('connection lost'), hold = gate(), text = dumpText({ atoms: 100, frames: 10 })
    const source = memorySource('Run.dump', text, { chunk: 8000, beforeChunk: async offset => { if (offset >= 16_000) { await hold.opened; throw lost } } })
    const reader = await testOpener()([source]), refused = expect(reader.frame(9)).rejects.toBe(lost)
    hold.open()
    const progress = await settled(reader)
    await refused
    expect(progress).toMatchObject({ complete: false, failure: { source: 'Run.dump', message: 'connection lost' } })
    expect((await reader.frame(progress.indexedFrames - 1)).step).toBe((progress.indexedFrames - 1) * 100)
    await expect(reader.frame(progress.indexedFrames)).rejects.toBe(lost)
  })

  it('reports damage in the middle of a gzip file with frames before it intact', async () => {
    const bytes = gzipSync(dumpText({ atoms: 2000, frames: 40 }))
    bytes.fill(0xFF, bytes.length - 60_000, bytes.length - 59_000)
    const { progress } = await openAll([memorySource('Run.dump.gz', bytes)])
    expect(progress.indexedFrames).toBeGreaterThan(20)
    expect(progress.failure?.message).toMatch(/^Run\.dump\.gz: .*\(compressed byte \d+\)$/u)
  })

  it('closes its sources with the reader, after a failure and after an abort', async () => {
    const open = testOpener(), good = memorySource('Run.dump', dumpText()), reader = await open([good])
    expect(good.isClosed()).toBe(false)
    await reader.close()
    expect(good.isClosed()).toBe(true)
    await expect(reader.frame(0)).rejects.toThrow('closed')

    const bad = memorySource('notes.txt', 'nothing to see\n')
    await expect(open([bad])).rejects.toThrow('notes.txt: unknown format; expected a LAMMPS text dump')
    expect(bad.isClosed()).toBe(true)
    await expect(open([memorySource('x.bin', Buffer.from([1, 0, 2, 0]))])).rejects.toThrow('found binary data')

    const slow = memorySource('Run.dump', dumpText(), { latency: 60_000 }), controller = new AbortController(), pending = expect(open([slow], { signal: controller.signal })).rejects.toThrow('cancelled')
    setTimeout(() => { controller.abort(new Error('cancelled')) }, 20)
    await pending
    expect(slow.isClosed()).toBe(true)
  })
})

const dist = fileURLToPath(new URL('../dist', import.meta.url))
describe.skipIf(!existsSync(join(dist, 'worker.mjs')))('built package', () => {
  const folders: string[] = []
  afterAll(async () => { for (const folder of folders) await rm(folder, { recursive: true, force: true }) })
  it('runs from any folder, with nothing but its own two files', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'dsh slop trajectory #'))
    folders.push(folder)
    await writeFile(join(folder, 'Run.dump.gz'), gzipSync(dumpText()))
    for (const file of ['index.mjs', 'worker.mjs']) await cp(join(dist, file), join(folder, file))
    // A plain Node process, because Vitest would resolve the import itself.
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', `
      const { openTrajectory, summarizeStructure } = await import(process.argv[1]), bytes = await (await import('node:fs/promises')).readFile(process.argv[2])
      const source = { name: 'Run.dump.gz', size: bytes.length, version: '', read: async (at, length) => bytes.subarray(at, at + length), async *stream({ start = 0, end } = {}) { yield bytes.subarray(start, end) }, async close() {} }
      const reader = await openTrajectory([source]), frame = await reader.frame(4)
      console.log(frame.step, (await summarizeStructure(reader.header.topology, frame)).atomCount)
      await reader.close()`, pathToFileURL(join(folder, 'index.mjs')).href, join(folder, 'Run.dump.gz')])
    // Idle threads do not hold the process open: it ended by itself.
    expect(stdout).toBe('400 20\n')
  })
})
