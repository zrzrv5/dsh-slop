import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { launcherPath, launcherScript } from '../src/host/launcher-file.ts'
import { TerminalLauncherHost } from '../src/host/terminal-host.ts'
import { frame, FrameReader, FrameType } from '../src/launcher/frames.ts'
import { EchoTerminals } from './fixtures.ts'

const closers: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

const NOVA = { machineId: 'nova', machineName: 'Nova' }

async function start(connected = [{ id: 'nova', name: 'Nova' }]) {
  const root = await mkdtemp(join(tmpdir(), 'slop terminal '))
  const terminals = new EchoTerminals()
  const machine = { on: true }
  const host = new TerminalLauncherHost(root, { terminals: () => machine.on ? terminals : undefined, connected: async () => connected }, error => { throw error })
  closers.push(async () => { await host.close(); await rm(root, { recursive: true, force: true }) })
  await host.start()
  const script = await readFile(host.shellPath, 'utf8')
  const value = (name: string): string => new RegExp(`${name}=(?:'([^']*)'|([^"\\r\\n]*))`, 'u').exec(script)!.slice(1).find(Boolean)!.replaceAll('%%', '%')
  const socketPath = value('DSH_SLOP_TERMINAL_SOCKET'), token = value('DSH_SLOP_TERMINAL_TOKEN')
  /** What a launcher does, without a process. */
  const launch = (session = 's', hello: object = { token }) => {
    const socket: Socket = connect(socketPath)
    const seen = { text: '', code: undefined as number | undefined, closed: false }
    const reader = new FrameReader()
    socket.on('data', chunk => { for (const { type, body } of reader.push(chunk)) { if (type === FrameType.exit) seen.code = (JSON.parse(body.toString()) as { code: number }).code; else seen.text += body.toString() } })
    socket.on('close', () => { seen.closed = true }).on('error', () => undefined)
    socket.write(frame(FrameType.hello, JSON.stringify({ session, cols: 100, rows: 30, ...hello })))
    closers.push(() => { socket.destroy() })
    return { seen, socket, type: (text: string) => { socket.write(frame(FrameType.data, text)) }, shows: async (text: string) => { await vi.waitFor(() => { expect(seen.text).toContain(text) }) } }
  }
  return { host, terminals, machine, launch, socketPath, token }
}

describe('the Machine terminal', () => {
  it('opens the prepared folder once, then relays input, output, size and the exit code', async () => {
    const { host, terminals, launch } = await start()
    host.prepare('s', { ...NOVA, cwd: '/runs' })
    const one = launch()
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(1) })
    expect(terminals.requests[0]).toMatchObject({ machineId: 'nova', cwd: '/runs', cols: 100, rows: 30 })
    one.type('hello')
    await one.shows('hello')
    one.socket.write(frame(FrameType.resize, JSON.stringify({ cols: 60, rows: 20 })))
    await vi.waitFor(() => { expect(terminals.shells[0]!.sizes).toEqual(['60x20']) })
    terminals.shells[0]!.end(3)
    await vi.waitFor(() => { expect(one.seen).toMatchObject({ code: 3, closed: true }) })
    const next = launch()
    await next.shows('Connected Machines')
    expect(terminals.shells).toHaveLength(1)
  })

  it('keeps a prepared folder for its own Session', async () => {
    const { host, terminals, launch } = await start()
    host.prepare('s', NOVA)
    await launch('other').shows('Connected Machines')
    expect(terminals.requests).toHaveLength(0)
  })

  it('refuses a launcher without the token', async () => {
    const { host, terminals, launch } = await start()
    host.prepare('s', NOVA)
    const stranger = launch('s', { token: 'guess' })
    await vi.waitFor(() => { expect(stranger.seen).toEqual({ text: '', code: undefined, closed: true }) })
    expect(terminals.requests).toHaveLength(0)
  })

  it('lists connected Machines and opens the chosen one', async () => {
    const { terminals, launch } = await start([{ id: 'nova', name: 'Nova' }, { id: 'lab', name: 'Lab\u001b[2J' }])
    const menu = launch()
    await menu.shows('  2  Lab [2J')
    menu.type('9\r2\r')
    await vi.waitFor(() => { expect(terminals.requests.map(request => request.machineId)).toEqual(['lab']) })
  })

  it('leaves the menu on Ctrl-C', async () => {
    const { launch } = await start()
    const menu = launch()
    await menu.shows('Number')
    menu.type('\u0003')
    await vi.waitFor(() => { expect(menu.seen.code).toBe(0) })
  })

  it('allows four terminals per Machine and frees a place when one closes', async () => {
    const { host, terminals, launch } = await start()
    const open = async () => { host.prepare('s', NOVA); const before = terminals.shells.length; const launcher = launch(); await vi.waitFor(() => { expect(terminals.shells.length + (launcher.seen.text.includes('Close one') ? 1 : 0)).toBe(before + 1) }); return launcher }
    const [first] = [await open(), await open(), await open(), await open()]
    const fifth = await open()
    expect(fifth.seen.text).toContain('4 terminals are already open on Nova')
    first!.socket.destroy()
    await vi.waitFor(() => { expect(terminals.shells[0]!.closed).toBe(true) })
    fifth.type('\r')
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(5) })
  })

  it('tells busy from not connected, and tries again only when asked', async () => {
    const { host, terminals, launch } = await start()
    terminals.failure = new MachineIoError('busy', 'Busy')
    host.prepare('s', NOVA)
    const launcher = launch()
    await launcher.shows('connected but allows no further session')
    terminals.failure = new MachineIoError('not-connected', 'No')
    launcher.type('\r')
    await launcher.shows('Nova is not connected. Sign in')
    expect(terminals.requests).toHaveLength(2)
    terminals.failure = undefined
    launcher.type('\r')
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(1) })
  })

  it('offers the same folder again after a lost connection', async () => {
    const { host, terminals, launch } = await start()
    host.prepare('s', { ...NOVA, cwd: '/runs' })
    const launcher = launch()
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(1) })
    terminals.shells[0]!.lose()
    await launcher.shows('The connection to Nova was lost.')
    launcher.type('\r')
    await vi.waitFor(() => { expect(terminals.requests[1]).toMatchObject({ cwd: '/runs' }) })
  })

  it('ends its shells when Machine is turned off', async () => {
    const { host, terminals, machine, launch } = await start()
    host.prepare('s', NOVA)
    const launcher = launch()
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(1) })
    machine.on = false
    await host.machineOff()
    await vi.waitFor(() => { expect(launcher.seen).toMatchObject({ code: 1, closed: true }) })
    expect(launcher.seen.text).toContain('Machine was turned off')
    const later = launch()
    await later.shows('Machine is off.')
  })

  it.skipIf(process.platform === 'win32')('is readable by its owner only, and gone after closing', async () => {
    const { host, socketPath } = await start()
    expect((await stat(host.shellPath)).mode & 0o777).toBe(0o700)
    expect((await stat(socketPath)).mode & 0o077).toBe(0)
    await host.close()
    expect([existsSync(host.shellPath), existsSync(socketPath)]).toEqual([false, false])
  })
})

describe('the launcher program', () => {
  const program = fileURLToPath(new URL('../src/launcher/main.ts', import.meta.url))
  const run = (env: Record<string, string>) => {
    const child = spawn(process.execPath, [program], { env: { ...process.env, ...env } })
    closers.push(() => { child.kill() })
    const seen = { text: '', code: undefined as number | null | undefined }
    child.stdout.on('data', data => { seen.text += String(data) })
    child.on('exit', code => { seen.code = code })
    return { child, seen }
  }

  it('relays a real process and exits with the shell’s code', async () => {
    const { host, terminals, socketPath, token } = await start()
    host.prepare('chat', NOVA)
    const { child, seen } = run({ DSH_SESSION_ID: 'chat', DSH_SLOP_TERMINAL_SOCKET: socketPath, DSH_SLOP_TERMINAL_TOKEN: token })
    await vi.waitFor(() => { expect(terminals.shells).toHaveLength(1) }, 10_000)
    child.stdin.write('ping')
    await vi.waitFor(() => { expect(seen.text).toContain('ping') })
    terminals.shells[0]!.end(7)
    await vi.waitFor(() => { expect(seen.code).toBe(7) })
  }, 15_000)

  it('explains itself when the Host is not there', async () => {
    const { seen } = run({ DSH_SLOP_TERMINAL_SOCKET: join(tmpdir(), 'no-such-slop-socket'), DSH_SLOP_TERMINAL_TOKEN: 'x' })
    await vi.waitFor(() => { expect(seen).toMatchObject({ code: 1, text: expect.stringContaining('DSH-SLOP is not running') as string }) }, 10_000)
  }, 15_000)

  it('quotes paths for each shell', () => {
    const script = { node: "/Apps/It's Node/node", program: '/a b/main.mjs', socket: '/tmp/s', token: 't' }
    expect(launcherScript(script, 'linux')).toContain(`exec '/Apps/It'\\''s Node/node' '/a b/main.mjs'`)
    const windows = launcherScript({ ...script, node: 'C:\\100% Node\\node.exe', program: 'C:\\a b\\main.mjs' }, 'win32')
    expect(windows).toContain('"C:\\100%% Node\\node.exe" "C:\\a b\\main.mjs"\r\n')
    expect(launcherPath('/data', 'win32')).toMatch(/Machine terminal\.cmd$/u)
  })

  it('reads frames however they arrive, and rejects other traffic', () => {
    const bytes = Buffer.concat([frame(FrameType.data, 'one'), frame(FrameType.data, '')])
    const reader = new FrameReader()
    expect([...bytes].flatMap(byte => reader.push(Buffer.from([byte]))).map(({ body }) => body.toString())).toEqual(['one', ''])
    expect(() => new FrameReader().push(Buffer.from('GET / HTTP/1.1\r\n'))).toThrow('Unexpected data')
  })
})
