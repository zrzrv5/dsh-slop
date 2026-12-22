import { gzipSync } from 'node:zlib'
import { decodeFrame, MachineIoError, type ByteSource, type Frame } from '@dsh-slop/workbench-contract'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { modelText, viewStructure } from '../src/host/structure-tool.ts'
import { IdleSource } from '../src/host/trajectory/idle-source.ts'
import { firstStep, trajectorySources } from '../src/host/trajectory/sources.ts'
import { Trajectories } from '../src/host/trajectory/trajectories.ts'
import type { TrajectoryAsk, TrajectoryNews } from '../src/protocol.ts'
import { dump, MemoryFiles, poscar } from './fixtures.ts'
import { trajectoryHost } from './trajectory-host.ts'

const closers: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })
const never = new AbortController().signal
const M = 'm'

describe('a file that is read now and then', () => {
  const source = (files: MemoryFiles, idle: number, opened?: ByteSource) => new IdleSource('f', files.stat('/f').size, files.stat('/f').version, async () => await files.api.open({ machineId: M, path: '/f' }), opened, idle)

  it('holds a session only while it is read, and opens the same version again', async () => {
    const files = new MemoryFiles()
    files.put('/f', 'abcdef')
    const file = source(files, 10, await files.api.open({ machineId: M, path: '/f' }))
    expect(files.held).toBe(1)
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    expect(Buffer.from(await file.read(1, 2)).toString()).toBe('bc')
    expect([files.held, files.opened]).toEqual([1, 2])
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    files.put('/f', 'other!')
    await expect(file.read(0, 1)).rejects.toMatchObject({ code: 'stale-version' })
    expect(files.held).toBe(0)
  })

  it('opens again after a failed read, and stays closed once closed', async () => {
    const files = new MemoryFiles()
    files.put('/f', 'abcdef')
    const file = source(files, 60_000)
    await file.read(0, 1)
    files.failure = new MachineIoError('transport', 'Lost')
    await expect(file.read(0, 1)).rejects.toMatchObject({ code: 'transport' })
    expect(files.held).toBe(0)
    files.failure = undefined
    expect((await file.read(0, 6)).length).toBe(6)
    await file.close()
    expect(files.held).toBe(0)
    await expect(file.read(0, 1)).rejects.toMatchObject({ code: 'aborted' })
  })
})

describe('the files behind a path', () => {
  const names = async (files: MemoryFiles, path: string, parts?: readonly string[]) => (await trajectorySources(files.api, { machineId: M, path, ...(parts === undefined ? {} : { parts }) }, never)).map(({ name }) => name)

  it('puts restart parts in the order of the run', async () => {
    const files = new MemoryFiles()
    files.put('/r/Run.dump', dump([200, 300]))
    files.put('/r/Run.part1.dump', dump([0, 100]))
    expect(await names(files, '/r/Run.dump', ['/r/Run.part1.dump', '/r/Run.dump'])).toEqual(['Run.part1.dump', 'Run.dump'])
    files.put('/r/XDATCAR.10', 'x')
    files.put('/r/XDATCAR.9', 'x')
    expect(await names(files, '/r/XDATCAR.10', ['/r/XDATCAR.9'])).toEqual(['XDATCAR.9', 'XDATCAR.10'])
  })

  it('reads the first step from the start of a .gz file', () => {
    expect(firstStep(gzipSync(dump([4200, 4300], 3000)).subarray(0, 9_000))).toBe(4200)
    expect(firstStep(Buffer.from('POSCAR'))).toBeUndefined()
  })

  it('takes NEB images in order, relaxed where they are written', async () => {
    const files = new MemoryFiles()
    for (const image of ['00', '01', '02', '10']) files.put(`/neb/${image}/POSCAR`, poscar(1))
    files.put('/neb/01/CONTCAR', poscar(2))
    files.put('/neb/02/CONTCAR', '')
    files.put('/neb/INCAR', '')
    expect(await names(files, '/neb')).toEqual(['00/POSCAR', '01/CONTCAR', '02/POSCAR', '10/POSCAR'])
    expect(files.held).toBe(0)
  })

  it('finds a DeePMD system from its folder, a set or one of its files', async () => {
    const files = new MemoryFiles()
    for (const name of ['type.raw', 'type_map.raw', 'set.000/coord.npy', 'set.000/box.npy', 'set.001/coord.npy', 'notes.txt', 'set.001/force.npy']) files.put(`/d/water/${name}`, 'x')
    const expected = ['water/set.000/box.npy', 'water/set.000/coord.npy', 'water/set.001/coord.npy', 'water/type.raw', 'water/type_map.raw']
    for (const path of ['/d/water', '/d/water/set.001', '/d/water/set.000/coord.npy', '/d/water/type.raw']) expect((await names(files, path)).sort()).toEqual(expected)
    await expect(names(files, '/d')).rejects.toMatchObject({ code: 'unsupported' })
  })
})

async function socket(files: MemoryFiles, linger = 20) {
  const host = await trajectoryHost(files, linger)
  closers.push(host.close)
  const connect = async (protocol = `dsh-slop.v1.${host.nonce}`, headers: Record<string, string> = { origin: host.origin }, path = '/t') => {
    const client = new WebSocket(`${host.address}${path}`, protocol, { headers })
    const news: TrajectoryNews[] = [], frames: { readonly id: number; readonly request: number; readonly frame: Frame }[] = []
    client.on('message', (data: Buffer, binary) => {
      if (binary) frames.push({ id: data.readUInt32LE(0), request: data.readUInt32LE(4), frame: decodeFrame(new Uint8Array(data).subarray(8)) })
      else news.push(JSON.parse(String(data)) as TrajectoryNews)
    })
    await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject) })
    closers.push(() => { client.terminate() })
    const ask = (message: TrajectoryAsk): void => { client.send(JSON.stringify(message)) }
    const open = async (id: number, path: string): Promise<void> => {
      ask({ type: 'open', id, trajectory: { machineId: M, path } })
      await vi.waitFor(() => { expect(news.some(item => item.id === id && (item.type === 'failed' || (item.type === 'progress' && item.progress.complete)))).toBe(true) }, 5_000)
    }
    return { client, news, frames, ask, open, failure: (id: number) => news.find(item => item.id === id && item.type === 'failed') }
  }
  return { connect, ...host }
}

describe('the trajectory socket', () => {
  it('admits only this page: nonce, Origin and no query', async () => {
    const { connect } = await socket(new MemoryFiles())
    await expect(connect('dsh-slop.v1.wrong')).rejects.toThrow('403')
    await expect(connect(undefined, {})).rejects.toThrow('403')
    await expect(connect(undefined, { origin: 'https://example.com' })).rejects.toThrow('403')
    await expect(connect(undefined, undefined, '/t?a=1')).rejects.toThrow('400')
    const { client } = await connect()
    const closed = new Promise(resolve => { client.once('close', resolve) })
    client.send('{"type":"open","id":0}')
    expect(await closed).toBe(1008)
  })

  it('sends the first frame with its topology, then any frame, and shares one reader', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump([0, 100, 200], 3, 'Mg'))
    const { connect } = await socket(files)
    const page = await connect()
    await page.open(1, '/run.dump')
    expect(page.news[0]).toMatchObject({ type: 'opened', header: { format: 'lammps-dump', sources: ['run.dump'] }, versions: [files.stat('/run.dump').version] })
    expect(page.frames[0]).toMatchObject({ id: 1, request: 0, frame: { index: 0, step: 0, topology: { atomCount: 3, species: [{ label: 'Mg', element: 'Mg' }] } } })
    page.ask({ type: 'frame', id: 1, request: 7, index: 2 })
    await vi.waitFor(() => { expect(page.frames.at(-1)).toMatchObject({ request: 7, frame: { index: 2, step: 200 } }) })
    expect(page.frames.at(-1)!.frame.tolerance).toBeUndefined()
    page.ask({ type: 'frame', id: 1, request: 8, index: 9 })
    await vi.waitFor(() => { expect(page.news.at(-1)).toMatchObject({ type: 'failed', request: 8, code: 'unreadable' }) })

    const other = await connect()
    await other.open(1, '/run.dump')
    page.client.terminate()
    other.ask({ type: 'frame', id: 1, request: 1, index: 1 })
    await vi.waitFor(() => { expect(other.frames.at(-1)!.frame.step).toBe(100) })
    other.client.terminate()
    await vi.waitFor(() => { expect(files.held).toBe(0) })
  })

  it.each([
    ['an empty file', '', 'no-frames'],
    ['a run that wrote half a frame', dump([0], 50).slice(0, 300), 'no-frames'],
    ['something else', 'hello\nworld\n', 'unreadable'],
  ])('says what is wrong with %s', async (_name, text, code) => {
    const files = new MemoryFiles()
    files.put('/f', text)
    const { connect, warnings } = await socket(files)
    const page = await connect()
    await page.open(1, '/f')
    expect(page.failure(1)).toMatchObject({ code })
    expect(warnings).toEqual([])
    await vi.waitFor(() => { expect(files.held).toBe(0) })
  })

  it('keeps complete frames of a cut .gz and names the Machine’s own failures', async () => {
    const files = new MemoryFiles()
    const whole = gzipSync(dump([0, 1, 2, 3, 4], 4000)).toString('latin1')
    files.put('/cut.dump.gz', whole.slice(0, whole.length / 2))
    const { connect } = await socket(files)
    const page = await connect()
    await page.open(1, '/cut.dump.gz')
    const last = page.news.at(-1) as Extract<TrajectoryNews, { type: 'progress' }>
    expect(last.progress.notices.map(({ code }) => code)).toContain('truncated')
    expect(last.progress.indexedFrames).toBeGreaterThan(0)
    await page.open(2, '/missing')
    expect(page.failure(2)).toMatchObject({ code: 'not-found' })
    files.failure = new MachineIoError('not-connected', 'Off')
    await page.open(3, '/cut.dump.gz')
    expect(page.failure(3)).toMatchObject({ code: 'not-connected' })
  })

  it('stops reading when the page closes the trajectory before its first frame', async () => {
    const files = new MemoryFiles()
    files.put('/f', dump([0], 9000))
    const gate = Promise.withResolvers<void>()
    files.beforeRead = async () => { await gate.promise }
    const { connect } = await socket(files, 60_000)
    const page = await connect()
    page.ask({ type: 'open', id: 1, trajectory: { machineId: M, path: '/f' } })
    await vi.waitFor(() => { expect(files.held).toBe(1) })
    page.ask({ type: 'close', id: 1 })
    gate.resolve()
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    expect(page.news.filter(({ type }) => type !== 'opening')).toEqual([])
  })

  it('tells the page when the Machine component goes away', async () => {
    const files = new MemoryFiles()
    files.put('/f', dump([0]))
    const { connect, machineOff } = await socket(files)
    const page = await connect()
    await page.open(1, '/f')
    machineOff()
    await vi.waitFor(() => { expect(page.failure(1)).toMatchObject({ code: 'machine-off' }) })
    await page.open(2, '/f')
    expect(page.failure(2)).toMatchObject({ code: 'machine-off' })
    await vi.waitFor(() => { expect(files.held).toBe(0) })
  })
})

describe('slop_structure_view', () => {
  async function tool(files: MemoryFiles) {
    const trajectories = new Trajectories(() => files.api, 10)
    closers.push(async () => { await trajectories.close() })
    return async (args: Record<string, unknown>) => await viewStructure({ trajectories, directory: () => ({ invoke: async () => ({ ok: true, value: { name: 'Nova' } }) }) }, { machineId: M, ...args }, never)
  }

  it('measures one frame and keeps file versions from the model', async () => {
    const files = new MemoryFiles()
    files.put('/neb/00/POSCAR', poscar(2))
    files.put('/neb/01/POSCAR', poscar(1.5))
    const card = await (await tool(files))({ path: '/neb', frame: 2, caption: 'Second image' })
    expect(card.view).toMatchObject({
      machineName: 'Nova', folder: '/neb', format: 'vasp-poscar', files: ['00/POSCAR', '01/POSCAR'], frame: 2, frames: { found: 2, complete: true }, atomCount: 2,
      composition: [{ label: 'Mg', element: 'Mg', count: 1 }, { label: 'O', element: 'O', count: 1 }],
      cell: { lengths: [4, 4, 4], angles: [90, 90, 90], volume: 64, periodic: [true, true, true] },
      minimumDistance: { distance: 1.5, atoms: [{ id: 1, label: 'Mg' }, { id: 2, label: 'O' }], ownImage: false },
    })
    expect(card.versions).toHaveLength(2)
    const text = modelText({ ok: true, value: card })
    expect(JSON.parse(text)).toMatchObject({ ok: true, value: { atomCount: 2 } })
    expect(text).not.toContain('versions')
  })

  it('reads to the end for the last frame and names it when asked for more', async () => {
    const files = new MemoryFiles()
    files.put('/r/run.dump', dump([0, 100, 200]))
    const view = await tool(files)
    expect((await view({ path: '/r/run.dump', frame: -1, elements: ['Mg'] })).view).toMatchObject({ frame: 3, step: 200, folder: '/r', composition: [{ label: 'Mg', element: 'Mg', count: 2 }] })
    await expect(view({ path: '/r/run.dump', frame: 9 })).rejects.toThrow('Frame 9 does not exist; the last frame is 3.')
    await expect(view({ path: '/r/run.dump', frame: 0 })).rejects.toThrow('frame counts from 1')
  })
})
