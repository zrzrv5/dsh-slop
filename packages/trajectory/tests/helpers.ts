import { afterEach } from 'vitest'
import type { ByteSource, FileVersion, Frame, OpenTrajectory, TrajectoryProgress, TrajectoryReader } from '@dsh-slop/workbench-contract'
import { createTrajectoryOpener, type TrajectoryLimits } from '../src/index.ts'

export interface FakeSource extends ByteSource {
  readonly reads: { readonly offset: number; readonly length: number }[]
  readonly streamed: () => number
  readonly isClosed: () => boolean
}

/** A source in memory. `latency` delays every read and the first streamed chunk, like a round trip. */
export function memorySource(name: string, content: string | Uint8Array, options: { readonly chunk?: number; readonly latency?: number; readonly beforeChunk?: (offset: number) => Promise<void> | void } = {}): FakeSource {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'latin1') : content, { chunk = 65_536, latency = 0, beforeChunk } = options
  const reads: { offset: number; length: number }[] = []
  let streamed = 0, closed = false
  const wait = async (signal?: AbortSignal): Promise<void> => {
    if (latency > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, latency)
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason as Error) }, { once: true })
      })
    }
    signal?.throwIfAborted()
  }
  return {
    name, size: bytes.length, version: 'test' as FileVersion, reads, streamed: () => streamed, isClosed: () => closed,
    async read(offset, length, signal) {
      reads.push({ offset, length })
      await wait(signal)
      return Uint8Array.from(bytes.subarray(offset, offset + length))
    },
    async *stream({ start = 0, end = bytes.length, signal } = {}) {
      await wait(signal)
      for (let at = start; at < end; at += chunk) {
        await beforeChunk?.(at)
        signal?.throwIfAborted()
        const part = Uint8Array.from(bytes.subarray(at, Math.min(end, at + chunk)))
        streamed += part.length
        yield part
      }
    },
    async close() { closed = true },
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** An opener whose readers and threads are gone when the test ends. */
export function testOpener(limits: TrajectoryLimits = {}): OpenTrajectory {
  const opener = createTrajectoryOpener({ decodeThreads: 2, ...limits })
  cleanups.push(() => opener.close())
  return async (sources, options) => {
    const reader = await opener.open(sources, options)
    cleanups.push(() => reader.close())
    return reader
  }
}

export function settled(reader: TrajectoryReader): Promise<TrajectoryProgress> {
  return new Promise(resolve => {
    const check = (): void => { if (reader.progress.complete || reader.progress.failure !== undefined) resolve(reader.progress) }
    reader.onProgress(check)
    check()
  })
}

export async function openAll(sources: readonly ByteSource[], options?: Parameters<OpenTrajectory>[1], limits?: TrajectoryLimits): Promise<{ reader: TrajectoryReader; progress: TrajectoryProgress; frames: Frame[] }> {
  const reader = await testOpener(limits)(sources, options), progress = await settled(reader), frames: Frame[] = []
  for (let i = 0; i < progress.indexedFrames; i++) frames.push(await reader.frame(i))
  return { reader, progress, frames }
}

export const rounded = (values: Iterable<number>, digits = 4): number[] => Array.from(values, value => Number(value.toFixed(digits)) + 0)

/** Deterministic numbers in [0, 1). */
export function random(seed = 1): () => number {
  let state = seed
  return () => {
    state = state + 0x6D2B79F5 | 0
    let t = Math.imul(state ^ state >>> 15, 1 | state)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

export interface DumpOptions { readonly atoms?: number; readonly frames?: number; readonly firstStep?: number; readonly every?: number; readonly seed?: number }

/** `id type element x y z` frames with ids in shuffled order, as a parallel LAMMPS run writes them. */
export function dumpText({ atoms = 20, frames = 5, firstStep = 0, every = 100, seed = 1 }: DumpOptions = {}): string {
  const next = random(seed), parts: string[] = []
  for (let frame = 0; frame < frames; frame++) {
    const edge = 10 + frame / 10
    parts.push(`ITEM: TIMESTEP\n${firstStep + frame * every}\nITEM: NUMBER OF ATOMS\n${atoms}\nITEM: BOX BOUNDS pp pp pp\n0 ${edge}\n0 ${edge}\n0 ${edge}\nITEM: ATOMS id type element x y z\n`)
    const order = Array.from({ length: atoms }, (_, i) => i + 1).map(id => ({ id, key: next() })).sort((a, b) => a.key - b.key)
    for (const { id } of order) parts.push(`${id} ${id % 3 + 1} ${['Li', 'Cl', 'O'][id % 3]} ${(next() * edge).toFixed(4)} ${(next() * edge).toFixed(4)} ${(next() * edge).toFixed(4)} \n`)
  }
  return parts.join('')
}
