/**
 * Time the built package on real files, or on a generated dump.
 *
 *   node scripts/bench.mjs first.dump.gz [second.dump.gz ...] [--latency 77]
 *   node scripts/bench.mjs --atoms 300000 [--frames 10]
 *
 * Several files are opened as one trajectory. `--latency` delays every read by that many milliseconds.
 * The generated file lives in a temporary folder and is deleted at the end.
 */
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createGzip } from 'node:zlib'
import { createTrajectoryOpener } from '../dist/index.mjs'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { atoms: { type: 'string' }, frames: { type: 'string', default: '10' }, latency: { type: 'string', default: '0' } } })
const latency = Number(values.latency)
let read = 0

async function fileSource(path) {
  const file = await open(path), { size } = await file.stat()
  return {
    name: basename(path), size, version: '',
    async read(offset, length) {
      await sleep(latency)
      const bytes = Buffer.allocUnsafeSlow(Math.min(length, size - offset)), { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
      read += bytesRead
      return bytes.subarray(0, bytesRead)
    },
    async *stream({ start = 0, end = size, signal } = {}) {
      await sleep(latency)
      for await (const chunk of createReadStream(path, { start, end: end - 1, signal, highWaterMark: 1 << 18 })) { read += chunk.length; yield chunk }
    },
    close: () => file.close(),
  }
}

/** Atoms on a jittered grid, written in shuffled order like a parallel LAMMPS run writes them. */
async function generate(path, atoms, frames) {
  const zip = createGzip(), file = createWriteStream(path), side = Math.ceil(Math.cbrt(atoms)), edge = side * 2.4
  zip.pipe(file)
  const order = Uint32Array.from({ length: atoms }, (_, i) => i)
  for (let i = atoms - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)), held = order[i]; order[i] = order[j]; order[j] = held }
  for (let frame = 0; frame < frames; frame++) {
    const lines = [`ITEM: TIMESTEP\n${frame * 1000}\nITEM: NUMBER OF ATOMS\n${atoms}\nITEM: BOX BOUNDS pp pp pp\n0 ${edge}\n0 ${edge}\n0 ${edge}\nITEM: ATOMS id type element x y z\n`]
    for (const i of order) {
      const place = [i % side, Math.floor(i / side) % side, Math.floor(i / side / side)].map(n => ((n + 0.3 + Math.random() * 0.4) * 2.4).toFixed(4))
      lines.push(`${i + 1} ${i % 3 + 1} ${['Li', 'Cl', 'O'][i % 3]} ${place.join(' ')} \n`)
    }
    if (!zip.write(lines.join(''))) await once(zip, 'drain')
  }
  zip.end()
  await once(file, 'close')
}

const ms = value => `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`
const mib = value => `${(value / 1048576).toFixed(1)} MiB`
async function timed(work) { const start = performance.now(), result = await work(); return [performance.now() - start, result] }
const spread = times => { times.sort((a, b) => a - b); return `median ${ms(times[times.length >> 1])}, worst ${ms(times.at(-1))} (${times.length})` }

async function run(paths) {
  const before = process.memoryUsage().rss, sources = await Promise.all(paths.map(fileSource)), size = sources.reduce((sum, source) => sum + source.size, 0)
  // No frame cache, so that every read below really decodes.
  const opener = createTrajectoryOpener({ frameCacheBytes: 0 }), start = performance.now(), reader = await opener.open(sources)
  const { topology } = reader.header
  console.log(`${paths.map(path => basename(path)).join(' + ')}: ${mib(size)}, ${topology.atomCount} atoms`)
  const frame = await reader.frame(0)
  console.log(`  first frame      ${ms(performance.now() - start)}`)
  await new Promise(resolve => {
    const check = ({ complete, failure }) => { if (complete || failure) resolve() }
    reader.onProgress(check)
    check(reader.progress)
  })
  const { indexedFrames: frames, notices, failure } = reader.progress
  console.log(`  whole index      ${ms(performance.now() - start)}, ${frames} frames, ${mib(read)} read${failure ? `, failed: ${failure.message}` : ''}`)
  console.log(`  notices          ${notices.map(({ code, source, step }) => `${code} ${source}${step === undefined ? '' : ` at ${step}`}`).join('; ')}`)
  const indexed = read
  await reader.frame(frames - 1)
  const seeks = []
  for (let i = 0; i < Math.min(60, frames * 3); i++) seeks.push((await timed(() => reader.frame((i * 7919 + 13) % frames)))[0])
  console.log(`  random seek      ${spread(seeks)}`)
  const count = Math.min(frames, 120), [all] = await timed(() => Promise.all(Array.from({ length: count }, (_, i) => reader.frame(i))))
  console.log(`  read in parallel ${ms(all / count)} per frame, ${count} frames`)
  const summaries = []
  let summary
  for (let i = 0; i < 5; i++) { const [time, result] = await timed(() => opener.summarizeStructure(topology, frame)); summaries.push(time); summary = result }
  console.log(`  summary          ${spread(summaries)}; closest pair ${summary.minimumDistance?.distance.toFixed(4)}`)
  console.log(`  memory           ${mib(process.memoryUsage().rss - before)} more than at start; ${mib(read - indexed)} read again after indexing`)
  await reader.close()
  await opener.close()
}

if (values.atoms === undefined) {
  if (positionals.length === 0) throw new Error('Give a trajectory path or --atoms')
  await run(positionals)
} else {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-slop-bench-'))
  try {
    const path = join(folder, 'synthetic.dump.gz'), [time] = await timed(() => generate(path, Number(values.atoms), Number(values.frames)))
    console.log(`generated in ${ms(time)}`)
    await run([path])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
