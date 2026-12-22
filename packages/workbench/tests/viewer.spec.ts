import { MachineIoError, type FileEntry } from '@dsh-slop/workbench-contract'
import { defaultSettings } from '@dsh-slop/trajectory-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { en } from '../src/client/locales.ts'
import { TrajectoryLink, type LinkSocket } from '../src/client/trajectory/link.ts'
import { folderMayHoldStructure, looksLikeStructure, mayBeText, partsOfRun } from '../src/client/trajectory/names.ts'
import { connectionFailure, OpenTrajectory, structureName, ViewMemory, viewerKey, viewerTitle } from '../src/client/trajectory/open-trajectory.ts'
import { structureCard, structureCardDefinition } from '../src/client/trajectory/structure-card.ts'
import { facts, formulaOf } from '../src/client/trajectory/StructureFigure.tsx'
import { CARD_KEY, type StructureView } from '../src/structure.ts'
import { dump, MemoryFiles } from './fixtures.ts'
import { trajectoryHost } from './trajectory-host.ts'

const closers: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

async function page(files: MemoryFiles) {
  const host = await trajectoryHost(files)
  const sockets: WebSocket[] = []
  let reachable = true
  const link = new TrajectoryLink(async () => {
    if (!reachable) throw new Error('refused')
    const socket = new WebSocket(`${host.address}/t`, `dsh-slop.v1.${host.nonce}`, { headers: { origin: host.origin } })
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    sockets.push(socket)
    return socket as unknown as LinkSocket
  })
  closers.push(host.close, () => { link.close() })
  const open = async (path: string): Promise<OpenTrajectory> => {
    const trajectory = new OpenTrajectory({ machineId: 'm', path }, link)
    closers.push(() => { trajectory.close() })
    await trajectory.load()
    return trajectory
  }
  return { host, link, sockets, open, cut: () => { sockets.at(-1)!.terminate() }, reach: (on: boolean) => { reachable = on } }
}

function ready(trajectory: OpenTrajectory) {
  const state = trajectory.state.getSnapshot()
  if (state.phase !== 'ready') throw new Error(`The trajectory is ${JSON.stringify(state)}`)
  return state
}

describe('a trajectory in the browser', () => {
  it('shares one connection, serves the first frame from memory and closes what nobody uses', async () => {
    const files = new MemoryFiles()
    files.put('/a.dump', dump([0, 10, 20]))
    files.put('/b.dump', dump([5]))
    const { open, sockets } = await page(files)
    const [a, b] = await Promise.all([open('/a.dump'), open('/b.dump')]), { client } = ready(a)
    expect(sockets).toHaveLength(1)
    await vi.waitFor(() => { expect(client.progress).toMatchObject({ complete: true, indexedFrames: 3 }) })
    expect(await client.frame(2)).toMatchObject({ index: 2, step: 20 })
    expect(client.header.topology.atomCount).toBe(2)
    expect((await ready(b).client.frame(0)).step).toBe(5)
    await expect(client.frame(7)).rejects.toMatchObject({ code: 'unreadable' })
    expect(client.link).toBe('live')
    a.close(); b.close()
    await expect(client.frame(1)).rejects.toMatchObject({ code: 'aborted' })
    await vi.waitFor(() => { expect(files.held).toBe(0) })
  })

  it('reconnects by itself and continues in the same version', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump([0, 10, 20]))
    const { open, cut, sockets } = await page(files)
    const trajectory = await open('/run.dump'), { client } = ready(trajectory), links: string[] = []
    await vi.waitFor(() => { expect(client.progress.complete).toBe(true) })
    client.onLink(link => { links.push(link) })
    cut()
    await vi.waitFor(() => { expect(links).toEqual(['lost']) })
    expect(connectionFailure(trajectory.state.getSnapshot())?.code).toBe('offline')
    await expect(client.frame(1)).rejects.toMatchObject({ code: 'offline' })
    trajectory.resume()
    await vi.waitFor(() => { expect(links).toEqual(['lost', 'live']) })
    expect(sockets).toHaveLength(2)
    expect((await client.frame(1)).step).toBe(10)
    expect(ready(trajectory)).toMatchObject({ client, changed: false })
  })

  it('says that the file changed instead of mixing two versions', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump([0, 10, 20]))
    const { open, cut } = await page(files)
    const trajectory = await open('/run.dump'), { client } = ready(trajectory)
    files.put('/run.dump', dump([7, 8, 9, 10]))
    cut()
    await vi.waitFor(() => { expect(client.link).toBe('lost') })
    trajectory.resume()
    await vi.waitFor(() => { expect(ready(trajectory).changed).toBe(true) })
    expect((await client.frame(0)).step).toBe(0)
    await expect(client.frame(1)).rejects.toMatchObject({ code: 'stale-version' })
    expect(client.link).toBe('live')
    await trajectory.load()
    expect(ready(trajectory).changed).toBe(false)
    expect((await ready(trajectory).client.frame(0)).step).toBe(7)
  })

  it('goes on reading where a lost Machine connection stopped it', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump(Array.from({ length: 400 }, (_, i) => i), 100))
    let chunks = 0
    const cut = Promise.withResolvers<void>()
    files.beforeRead = async () => { if (++chunks > 3) await cut.promise }
    const { open } = await page(files)
    const trajectory = await open('/run.dump'), { client } = ready(trajectory)
    files.failure = new MachineIoError('not-connected', 'Gone')
    cut.resolve()
    await vi.waitFor(() => { expect(connectionFailure(trajectory.state.getSnapshot())?.code).toBe('not-connected') })
    const seen = client.progress.indexedFrames, counts: number[] = []
    client.onProgress(({ indexedFrames }) => { counts.push(indexedFrames) })
    expect(client.progress).toMatchObject({ complete: false })
    expect(client.progress.failure).toBeUndefined()
    files.failure = undefined
    trajectory.resume()
    await vi.waitFor(() => { expect(client.progress).toMatchObject({ complete: true, indexedFrames: 400 }) }, 5_000)
    expect([seen, ...counts]).toEqual([seen, ...counts].toSorted((a, b) => a - b))
    expect(ready(trajectory).lost).toBeUndefined()
  })

  it('opens later when the Machine was not there', async () => {
    const files = new MemoryFiles()
    files.put('/run.dump', dump([0]))
    files.failure = new MachineIoError('not-connected', 'Sign in')
    const { open, reach } = await page(files)
    const trajectory = await open('/run.dump')
    expect(connectionFailure(trajectory.state.getSnapshot())?.code).toBe('not-connected')
    files.failure = undefined
    trajectory.resume()
    await vi.waitFor(() => { expect(trajectory.state.getSnapshot().phase).toBe('ready') })
    reach(false)
    files.put('/none', '')
    expect((await open('/none')).state.getSnapshot()).toMatchObject({ phase: 'failed', failure: { code: 'no-frames' } })
  })

  it('stops the Host when it is closed before the first frame', async () => {
    const files = new MemoryFiles(), gate = Promise.withResolvers<void>()
    files.put('/run.dump', dump([0]))
    files.beforeRead = async () => { await gate.promise }
    const { link } = await page(files)
    const trajectory = new OpenTrajectory({ machineId: 'm', path: '/run.dump' }, link), loading = trajectory.load()
    await vi.waitFor(() => { expect(files.held).toBe(1) })
    trajectory.close()
    await loading
    gate.resolve()
    await vi.waitFor(() => { expect(files.held).toBe(0) })
    expect(trajectory.state.getSnapshot().phase).toBe('loading')
  })
})

describe('where a viewer was', () => {
  const at = (frame: number) => ({ frame, settings: defaultSettings })

  it('keeps waiting for a frame that is not read yet, until someone moves', () => {
    const memory = new ViewMemory({ frame: 300 })
    memory.restore()
    memory.remember(at(12))
    expect(memory.restore()).toMatchObject({ frame: 300, settings: defaultSettings })
    memory.remember(at(40))
    memory.remember(at(41))
    expect(memory.restore()).toMatchObject({ frame: 41 })
  })

  it('returns to the frame it reached', () => {
    const memory = new ViewMemory({ frame: 3 })
    memory.restore()
    memory.remember(at(0))
    memory.remember(at(3))
    memory.remember(at(9))
    expect(memory.restore()).toMatchObject({ frame: 9 })
  })
})

describe('structures by their name', () => {
  it.each([
    ['/a/POSCAR', 'yes'], ['/a/CONTCAR.gz', 'yes'], ['/a/XDATCAR_1', 'yes'], ['/a/OUTCAR', 'yes'], ['/a/slab.vasp', 'yes'], ['/a/Run.part1.dump.gz', 'yes'],
    ['/a/dump.lammpstrj', 'yes'], ['/a/dump.1000', 'yes'], ['/s/set.000/coord.npy', 'yes'], ['/a/data.water', 'maybe'], ['/a/water.data', 'maybe'], ['/s/type.raw', 'maybe'],
    ['/a/in.lammps', 'maybe'], ['/a/POTCAR', undefined], ['/a/dumper.py', undefined], ['/a/notes.txt', undefined], ['/a/results.csv', undefined],
  ])('%s: %s', (path, kind) => { expect(looksLikeStructure(path)).toBe(kind) })

  it('offers a folder only when it can hold one, and text only where there may be some', () => {
    const entry = (name: string, kind: FileEntry['kind'] = 'directory'): FileEntry => ({ name, kind, size: 0, modifiedAt: 0, mode: 0 })
    expect(folderMayHoldStructure('/neb', ['00', '01', '02'].map(name => entry(name)))).toBe(true)
    expect(folderMayHoldStructure('/sys', [entry('set.000'), entry('type.raw', 'file')])).toBe(true)
    expect(folderMayHoldStructure('/src', [entry('00'), entry('a.py', 'file')])).toBe(false)
    expect(folderMayHoldStructure('/src', undefined)).toBe(false)
    expect(folderMayHoldStructure('/sys/set.000', undefined)).toBe(true)
    expect([mayBeText('/POSCAR'), mayBeText('/a.dump.gz'), mayBeText('/coord.npy')]).toEqual([true, false, false])
  })

  it('finds the parts of one run among other files', () => {
    const files = ['Run.dump.gz', 'Run.part1.dump.gz', 'Run.part2.dump.gz', 'Other.dump.gz', 'Run.log'].map((name): FileEntry => ({ name, kind: 'file', size: 1, modifiedAt: 0, mode: 0 }))
    expect(partsOfRun('/r/Run.dump.gz', files)).toEqual(['/r/Run.dump.gz', '/r/Run.part1.dump.gz', '/r/Run.part2.dump.gz'])
    expect(partsOfRun('/r/Other.dump.gz', files)).toEqual([])
    expect(partsOfRun('/r/Run.dump.gz', undefined)).toEqual([])
  })

  it('names a tab after the file, with its folder where the file alone says too little', () => {
    expect([structureName('/r/03/POSCAR'), structureName('/r/Run.dump.gz'), structureName('/POSCAR')]).toEqual(['03/POSCAR', 'Run.dump.gz', 'POSCAR'])
    const key = viewerKey({ machineId: 'm', path: '/r/03/CONTCAR', parts: ['/b', '/a'] })
    expect(key).toBe(viewerKey({ machineId: 'm', path: '/r/03/CONTCAR', parts: ['/a', '/b'], elements: [] }))
    expect(viewerTitle(`dsh-resource://slop-trajectory/${encodeURIComponent(key)}`)).toBe('03/CONTCAR')
  })
})

describe('the card in Chat', () => {
  const view: StructureView = {
    machineId: 'm', machineName: 'atlas', path: '/r/POSCAR', folder: '/r', format: 'poscar', files: ['POSCAR'], frame: 1, frames: { found: 1, complete: true }, atomCount: 1280,
    composition: [{ label: 'Mg', element: 'Mg', count: 1024 }, { label: 'O', element: 'O', count: 1 }], lengthUnit: 'angstrom',
    cell: { lengths: [10, 10.5, 20.12345], angles: [90, 90, 120], volume: 1, periodic: [true, true, true] },
    minimumDistance: { distance: 1.9204, ownImage: false, atoms: [{ id: 12, label: 'Mg' }, { id: 1025, label: 'O' }] }, notices: [],
  }
  const t = (key: keyof typeof en, params: Record<string, unknown> = {}): string => en[key].replaceAll(/\{(\w+)\}/gu, (_, name: string) => String(params[name]))

  it('shows the numbers of the tool result', () => {
    expect(formulaOf(view.composition)).toBe('Mg₁₀₂₄O')
    expect(formulaOf([{ label: '1', count: 20 }, { label: '2', element: 'O', count: 5 }])).toBe('1 20, 2 5')
    expect(facts(t, view).map(({ id, value, note }) => [id, value, note])).toEqual([
      ['atoms', '1,280', undefined], ['composition', 'Mg₁₀₂₄O', undefined], ['cell', '10 × 10.5 × 20.123 Å', '90° 90° 120°'], ['closest', '1.92 Å', 'Mg 12 – O 1025'],
    ])
    expect(facts(t, { ...view, lengthUnit: 'unknown', frame: 4, step: 300, notices: [{ code: 'truncated', source: 'a' }] }).map(({ id, value, note }) => [id, value, note]).slice(2)).toEqual([
      ['cell', '10 × 10.5 × 20.123', '90° 90° 120°'], ['closest', '1.92', 'Mg 12 – O 1025'], ['frame', '4', 'step 300'], ['truncated', '', en['card.truncated']],
    ])
  })

  it('comes from a finished call only, also inside a program', () => {
    const meta = { [CARD_KEY]: { view, versions: ['v1'] } }
    expect([structureCard(undefined), structureCard({}), structureCard({ [CARD_KEY]: null })]).toEqual([undefined, undefined, undefined])
    const match = (event: unknown) => structureCardDefinition.match(event as never)
    expect(match({ type: 'tool/result', surfaceOp: 'append', seq: 4, data: { message: { source: { callId: 'c1' } }, meta } })).toEqual({ id: 'c1', role: 'start' })
    expect(match({ type: 'tool/ptc-dispatch', seq: 5, data: { subCallId: 's1', meta } })).toEqual({ id: 's1', role: 'start' })
    expect(match({ type: 'tool/result', surfaceOp: 'append', seq: 4, data: { message: { source: { callId: 'c1' } } } })).toBeNull()
  })
})
