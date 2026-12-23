import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { decodeFrame, MachineIoError, type ByteSource, type Frame } from '@dsh-slop/workbench-contract'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { withSlashes } from '../src/host/host-files.ts'
import { modelText, viewStructure } from '../src/host/structure-tool.ts'
import { IdleSource } from '../src/host/trajectory/idle-source.ts'
import { machinePlace } from '../src/host/trajectory/place.ts'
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
  const source = (files: MemoryFiles, idle: number, opened?: ByteSource) => new IdleSource('f', files.stat('/f'), { open: async () => await files.api.open({ machineId: M, path: '/f' }), peek: async () => files.stat('/f') }, opened, idle)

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

describe('a file that a running job writes', () => {
  const text = 'a'.repeat(5_000) + 'b'.repeat(100_000)
  const opened = async (files: MemoryFiles) => new IdleSource('f', files.stat('/f'), { open: async () => await files.api.open({ machineId: M, path: '/f' }), peek: async () => files.stat('/f') }, await files.api.open({ machineId: M, path: '/f' }), 5)
  const setup = async () => {
    const files = new MemoryFiles()
    files.put('/f', text)
    const file = await opened(files)
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    return { files, file }
  }

  it('goes on with what was opened, and never beyond it', async () => {
    const { files, file } = await setup(), grown = vi.fn()
    file.onGrown = grown
    files.append('/f', 'new')
    const chunks: Uint8Array[] = []
    for await (const chunk of file.stream()) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toBe(text)
    expect((await file.read(104_990, 100)).length).toBe(10)
    files.append('/f', 'er')
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    expect((await file.read(0, 1)).length).toBe(1)
    expect(grown).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['replaced by a longer one', `${text.slice(0, -1)}c and more`],
    ['with another beginning', `x${text.slice(1)}and more`],
    ['shortened', text.slice(0, -1)],
    ['rewritten in the same size', `${text.slice(1)}b`],
  ])('refuses a file that was %s', async (_name, now) => {
    const { files, file } = await setup()
    files.put('/f', now)
    await expect(file.check()).rejects.toMatchObject({ code: 'stale-version' })
    await expect(file.read(0, 1)).rejects.toMatchObject({ code: 'stale-version' })
    expect([file.grown, files.held]).toEqual([false, 0])
  })

  it('is found again from a snapshot that a page kept', async () => {
    const { files, file } = await setup(), known = await file.snapshot()
    files.append('/f', 'new')
    const again = await (await opened(files)).at(known)
    expect([again.size, again.grown]).toEqual([text.length, true])
    files.put('/f', 'short')
    await expect((await opened(files)).at(known)).rejects.toMatchObject({ code: 'stale-version' })
    await vi.waitFor(() => { expect(files.held).toBe(0) })
  })
})

describe('the files behind a path', () => {
  const names = async (files: MemoryFiles, path: string, parts?: readonly string[]) => (await trajectorySources(machinePlace(files.api, M), { path, ...(parts === undefined ? {} : { parts }) }, never)).map(({ name }) => name)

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

async function socket(files: MemoryFiles, options: Parameters<typeof trajectoryHost>[1] = {}) {
  const host = await trajectoryHost(files, options)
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
    expect(page.news[0]).toMatchObject({ type: 'opened', header: { format: 'lammps-dump', sources: ['run.dump'] }, snapshot: [{ size: files.stat('/run.dump').size, version: files.stat('/run.dump').version, ends: expect.any(String) as string }], grown: false })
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
    const { connect } = await socket(files, { linger: 60_000 })
    const page = await connect()
    page.ask({ type: 'open', id: 1, trajectory: { machineId: M, path: '/f' } })
    await vi.waitFor(() => { expect(files.held).toBe(1) })
    page.ask({ type: 'close', id: 1 })
    gate.resolve()
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    expect(page.news.filter(({ type }) => type !== 'opening')).toEqual([])
  })

  it('reports growth, and a replacement as a failure', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump([0, 100]))
    const { connect } = await socket(files), page = await connect()
    await page.open(1, '/run.dump')
    page.ask({ type: 'check', id: 1 })
    await vi.waitFor(() => { expect(files.peeked).toBe(1) })
    expect(page.news.at(-1)!.type).toBe('progress')
    files.append('/run.dump', dump([200]))
    page.ask({ type: 'check', id: 1 })
    await vi.waitFor(() => { expect(page.news.at(-1)).toEqual({ type: 'grown', id: 1 }) })
    const { snapshot } = page.news[0] as Extract<TrajectoryNews, { type: 'opened' }>
    page.ask({ type: 'open', id: 2, trajectory: { machineId: M, path: '/run.dump' }, known: snapshot })
    await vi.waitFor(() => { expect(page.news.at(-1)).toMatchObject({ id: 2, type: 'progress', progress: { indexedFrames: 2, complete: true } }) })
    expect(page.news.find(({ id }) => id === 2)).toMatchObject({ type: 'opened', snapshot, grown: true })

    await page.open(3, '/run.dump')
    files.put('/run.dump', dump([5, 6, 7, 8]))
    page.ask({ type: 'check', id: 3 })
    await vi.waitFor(() => { expect(page.failure(3)).toMatchObject({ code: 'stale-version' }) })
    page.ask({ type: 'open', id: 4, trajectory: { machineId: M, path: '/run.dump' }, known: snapshot })
    await vi.waitFor(() => { expect(page.failure(4)).toMatchObject({ code: 'stale-version' }) })
  })

  it('keeps Host files open when the Machine component goes away', async () => {
    const root = await mkdtemp(join(tmpdir(), 'w'))
    closers.push(async () => { await rm(root, { recursive: true }) })
    await writeFile(join(root, 'run.dump'), dump([0, 100]))
    const { connect, machineOff } = await socket(new MemoryFiles(), { workspace: root }), page = await connect()
    page.ask({ type: 'open', id: 1, trajectory: { sessionId: 's', path: join(root, 'run.dump') } })
    await vi.waitFor(() => { expect(page.news.at(-1)).toMatchObject({ type: 'progress', progress: { complete: true } }) })
    machineOff()
    page.ask({ type: 'frame', id: 1, request: 1, index: 1 })
    await vi.waitFor(() => { expect(page.frames.at(-1)!.frame.step).toBe(100) })
    for (const [id, sessionId, path] of [[2, 'other', join(root, 'run.dump')], [3, 's', process.execPath]] as const) {
      page.ask({ type: 'open', id, trajectory: { sessionId, path } })
      await vi.waitFor(() => { expect(page.failure(id)).toMatchObject({ code: 'outside-workspace' }) })
    }
    // A Windows path reaches the workspace check instead of being refused as a request.
    page.ask({ type: 'open', id: 4, trajectory: { sessionId: 's', path: 'C:\\nowhere\\POSCAR' } })
    await vi.waitFor(() => { expect(page.failure(4)).toMatchObject({ code: 'not-found' }) })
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
  async function tool(files: MemoryFiles, workspace?: string) {
    const trajectories = new Trajectories({ machineFiles: () => files.api, workspaceOf: async sessionId => sessionId === 's' ? workspace : undefined }, 10)
    closers.push(async () => { await trajectories.close() })
    const services = { trajectories, directory: () => ({ invoke: async () => ({ ok: true, value: { name: 'Nova' } }) }) }
    return async (args: Record<string, unknown>, sessionId: string | undefined = 's') => await viewStructure(services, args, { sessionId, signal: never })
  }

  it('says what the file states about one frame, and keeps the rest from the model', async () => {
    const files = new MemoryFiles()
    files.put('/neb/00/POSCAR', poscar(2))
    files.put('/neb/01/POSCAR', poscar(1.5))
    const card = await (await tool(files))({ machineId: M, path: '/neb', frame: 2, caption: 'Second image' })
    expect(card).toMatchObject({ machine: { id: M, name: 'Nova' }, folder: '/neb', caption: 'Second image' })
    expect(card.snapshot).toHaveLength(2)
    expect(JSON.parse(modelText({ ok: true, value: card }))).toEqual({ schemaVersion: 1, ok: true, value: {
      path: '/neb', frame: 2, frames: { found: 2, complete: true }, atomCount: 2, types: [{ label: 'Mg', count: 1 }, { label: 'O', count: 1 }],
      cell: { lengths: [4, 4, 4], angles: [90, 90, 90] }, lengthUnit: 'angstrom', notices: [],
    } })
  })

  it('reads to the end for the last frame and names it when asked for more', async () => {
    const files = new MemoryFiles()
    files.put('/r/run.dump', dump([0, 100, 200]))
    const show = await tool(files), view = async (args: Record<string, unknown>) => await show({ machineId: M, path: '/r/run.dump', ...args })
    expect(await view({ frame: -1, elements: ['Mg'] })).toMatchObject({ folder: '/r', view: { frame: 3, step: 200, types: [{ label: 'Mg', count: 2 }] } })
    await expect(view({ frame: 9 })).rejects.toThrow('Frame 9 does not exist; the last frame is 3.')
    await expect(view({ frame: 0 })).rejects.toThrow('frame counts from 1')
  })

  it('shows a file of the calling Session’s workspace, whatever the arguments say', async () => {
    const root = await mkdtemp(join(tmpdir(), 'w'))
    closers.push(async () => { await rm(root, { recursive: true }) })
    await writeFile(join(root, 'POSCAR'), poscar(2))
    const show = await tool(new MemoryFiles(), root), card = await show({ path: 'POSCAR', sessionId: 'other', workspace: '/' })
    expect(card).toMatchObject({ folder: withSlashes(root), view: { path: withSlashes(join(root, 'POSCAR')), atomCount: 2 } })
    expect(card.machine).toBeUndefined()
    await expect(show({ path: '../x' })).rejects.toMatchObject({ code: 'not-found' })
    await expect(show({ path: 'POSCAR' }, 'other')).rejects.toThrow('not open')
    await expect(viewStructure({ trajectories: new Trajectories({ machineFiles: () => undefined, workspaceOf: async () => root }), directory: () => undefined }, { path: 'POSCAR' }, { sessionId: undefined, signal: never })).rejects.toThrow('only from a Session')
  })
})
