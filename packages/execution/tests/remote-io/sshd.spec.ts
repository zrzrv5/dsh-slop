import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { LOCAL_OWNER_PRINCIPAL_ID as OWNER } from '@dsh-slop/core'
import type { MachineTerminal } from '@dsh-slop/workbench-contract'
import { NativeSshBroker } from '../../src/native-ssh-broker.ts'
import { nativeAlgorithms } from '../../src/native-ssh-algorithms.ts'
import { DshProcessDriver } from '../../src/process-driver.ts'
import { createMachineIo, NativeChannels, OpenSshChannels, type MachineChannels, type MachineIo } from '../../src/remote-io/index.ts'
import { readPipelined } from '../../src/remote-io/pipelined-read.ts'
import { OpenSshBroker } from '../../src/ssh-broker.ts'
import type { AuthFlowSeam } from '../../src/types.ts'
import { collect, localSubprocess, MACHINE, SFTP_SERVER, SSHD, startSshd, temporaryRoot, type SshdFixture } from './fixtures.ts'

const authFlows = { begin: async () => { throw new Error('No sign-in may start') } } as unknown as AuthFlowSeam
let subprocess: Awaited<ReturnType<typeof localSubprocess>>

interface Setup {
  readonly server: SshdFixture
  readonly channels: MachineChannels
  readonly io: MachineIo
  connect(): Promise<void>
  exec(command: string): Promise<string>
}

const open: Setup[] = []
const closers: (() => Promise<void>)[] = []

async function setup(transport: 'openssh' | 'ssh2', options: Parameters<typeof startSshd>[1] = {}): Promise<Setup> {
  const server = await startSshd(await temporaryRoot(), options)
  const profiles = { get: async () => server.profile }
  const native = new NativeSshBroker(profiles, async profile => ({
    host: '127.0.0.1', port: profile.port!, username: profile.alias.split('@')[0]!, identityFiles: [profile.localKeyFilePath!], knownHostsFiles: [profile.trust.appKnownHostsPath!], algorithms: nativeAlgorithms(() => undefined),
  }), authFlows, server.root)
  const driver = new DshProcessDriver(subprocess.runtime)
  const openssh = new OpenSshBroker(profiles, driver, join(server.root, 's'), server.root, authFlows)
  const broker = transport === 'ssh2' ? native : openssh
  const channels = transport === 'ssh2' ? new NativeChannels(native) : new OpenSshChannels({ broker: openssh, subprocess: subprocess.runtime, cwd: server.root })
  const io = createMachineIo(channels, { quietStartMs: 1500 })
  const result: Setup = {
    server, channels, io,
    connect: async () => { await broker.release((await broker.connect(MACHINE, OWNER)).id, OWNER) },
    exec: async command => {
      const lease = await broker.connect(MACHINE, OWNER)
      try { return Buffer.from((await broker.run(lease.id, [command], undefined, 5000, 65536)).stdout).toString() } finally { await broker.release(lease.id, OWNER) }
    },
  }
  open.push(result)
  closers.push(async () => { await io.close(); await openssh.close(); await native.close(); await driver.close(); await server.close() })
  return result
}

/** Read terminal output until it matches. */
function reader(terminal: MachineTerminal): { until(pattern: RegExp): Promise<string>; rest(): Promise<string> } {
  const iterator = terminal.output[Symbol.asyncIterator]()
  const decoder = new TextDecoder()
  let seen = ''
  const next = async (): Promise<boolean> => { const { done, value } = await iterator.next(); if (done !== true) seen += decoder.decode(value, { stream: true }); return done !== true }
  return {
    until: async pattern => {
      while (!pattern.test(seen)) if (!await next()) throw new Error(`Terminal ended before ${pattern}: ${JSON.stringify(seen)}`)
      const match = seen
      seen = ''
      return match
    },
    rest: async () => { while (await next()); return seen },
  }
}

describe.skipIf(SSHD === undefined || SFTP_SERVER === undefined).each(['openssh', 'ssh2'] as const)('remote IO over a real loopback sshd (%s)', transport => {
  beforeAll(async () => { subprocess = await localSubprocess() })
  afterAll(async () => { await subprocess.close() })
  afterEach(async () => { vi.restoreAllMocks(); for (const close of closers.splice(0)) await close() })
  const send = (terminal: MachineTerminal, text: string) => terminal.write(Buffer.from(text))

  it('never connects by itself, and uses one login for everything', async () => {
    const { server, io, connect } = await setup(transport)
    await expect(io.files.list({ machineId: MACHINE, path: '/' })).rejects.toMatchObject({ code: 'not-connected' })
    await expect(io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'not-connected' })
    expect(server.connections()).toBe(0)
    await connect()
    const home = await io.files.home(MACHINE)
    expect(home).toMatch(/^\//u)
    const path = join(server.root, 'data'), data = randomBytes(1_500_000)
    await writeFile(path, data)
    const source = await io.files.open({ machineId: MACHINE, path })
    expect((await collect(source.stream())).equals(data)).toBe(true)
    await source.close()
    const target = { machineId: MACHINE, path: join(server.root, "it's \"new\"\n.txt") }
    const created = await io.files.writeText(target, { text: 'one', encoding: 'utf-8', eol: '\n' }, null)
    await io.files.writeText(target, { text: 'two', encoding: 'utf-8', eol: '\n' }, created.version)
    expect(await readFile(target.path, 'utf8')).toBe('two')
    expect((await readdir(server.root)).filter(name => name.startsWith('.dsh-slop'))).toEqual([])
    const terminal = await io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })
    await terminal.close()
    expect(server.connections()).toBe(1)
  })

  it('runs an interactive login shell: directory, size, UTF-8, Ctrl-C and exit code', async () => {
    const { server, io, connect } = await setup(transport)
    await connect()
    const cwd = join(server.root, `it's 数据 $(touch pwned) "x"`)
    await mkdir(cwd)
    const terminal = await io.terminals.open({ machineId: MACHINE, cwd, cols: 91, rows: 27 })
    const screen = reader(terminal)
    // Sent at once: early input must reach the shell, not a local terminal.
    await send(terminal, 'pwd; stty size; tty; echo "TERM=$TERM"; echo END-1\r')
    const first = await screen.until(/\nEND-1\r\n/u)
    expect(first).toContain(await realpath(cwd))
    expect(first).toContain('27 91')
    expect(first).toContain('/dev/')
    expect(first).toContain('TERM=xterm-256color')
    expect(first).not.toContain('dsh-slop-started')
    await terminal.resize(132, 43)
    await vi.waitFor(async () => { await send(terminal, 'stty size; echo END-2\r'); expect(await screen.until(/\nEND-2\r\n/u)).toContain('43 132') })
    const character = Buffer.from('数')
    await send(terminal, 'printf "<%s>\\n" "')
    await terminal.write(character.subarray(0, 1)); await terminal.write(character.subarray(1))
    await send(terminal, '"\r')
    expect(await screen.until(/<数>/u)).toContain('<数>')
    await send(terminal, 'sleep 30\r')
    await new Promise(resolve => { setTimeout(resolve, 300) })
    await send(terminal, '\u0003')
    // OpenSSH's escape sequence must reach the shell too.
    await send(terminal, '\r~.\recho END-3\r')
    // Some shells print the prompt first, so only the echoed command is told apart.
    await screen.until(/(?<!echo )END-3\r\n/u)
    await send(terminal, 'exit 7\r')
    await expect(terminal.done).resolves.toMatchObject({ exitCode: 7 })
    await screen.rest()
    await expect(readFile(join(server.root, 'pwned'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('closes a terminal whose shell does not end', async () => {
    const { io, connect } = await setup(transport)
    await connect()
    const terminal = await io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })
    await send(terminal, "trap '' HUP; echo READY-$((1 + 1)); sleep 8\r")
    await reader(terminal).until(/READY-2/u)
    const started = performance.now()
    await terminal.close()
    await expect(terminal.done).resolves.toMatchObject({ exitCode: null })
    expect(performance.now() - started).toBeLessThan(2_500)
  })

  it('explains a directory it cannot enter', async () => {
    const { server, io, connect } = await setup(transport)
    await connect()
    await writeFile(join(server.root, 'file'), ''); await mkdir(join(server.root, 'closed'), { mode: 0o000 })
    const start = async (name: string) => await io.terminals.open({ machineId: MACHINE, cwd: join(server.root, name), cols: 80, rows: 24 })
    await expect(start('missing')).rejects.toMatchObject({ code: 'not-found' })
    await expect(start('file')).rejects.toMatchObject({ code: 'not-a-directory' })
    await expect(start('closed')).rejects.toMatchObject({ code: 'permission-denied' })
  })

  it('ends the remote shell when a terminal closes or its request is cancelled', async () => {
    const { server, io, connect, exec } = await setup(transport)
    await connect()
    const terminal = await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
    const screen = reader(terminal)
    await send(terminal, 'echo "pid=$$."\r')
    const pid = /pid=(\d+)\./u.exec(await screen.until(/pid=\d+\./u))![1]!
    await terminal.close()
    await expect(terminal.done).resolves.toMatchObject({ exitCode: null })
    await vi.waitFor(async () => { expect(await exec(`ps -p ${pid} -o pid= || echo gone`)).toContain('gone') }, { timeout: 5000 })
    const controller = new AbortController()
    const cancelled = io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24, signal: controller.signal })
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'aborted' })
    // The shared connection survives a cancellation.
    expect(await exec('echo alive')).toContain('alive')
    expect(server.connections()).toBe(1)
  })

  it('works within one server session and gives it up for a terminal', async () => {
    const { server, io, connect } = await setup(transport, { config: ['MaxSessions 1'] })
    await connect()
    await writeFile(join(server.root, 'data'), Buffer.alloc(300_000))
    const source = await io.files.open({ machineId: MACHINE, path: join(server.root, 'data') })
    const [page, bytes] = await Promise.all([io.files.list({ machineId: MACHINE, path: server.root }), collect(source.stream())])
    expect(page.entries.map(entry => entry.name)).toContain('data')
    expect(bytes).toHaveLength(300_000)
    await expect(io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'busy' })
    await source.close()
    const terminal = await io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })
    await terminal.close()
    expect(server.connections()).toBe(1)
  })

  it('is busy, not disconnected, once the shared leases are used up', async () => {
    const { server, io, connect, exec } = await setup(transport)
    await connect()
    const terminals: MachineTerminal[] = []
    for (let index = 0; index < 8; index++) terminals.push(await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 }))
    await expect(io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'busy' })
    await expect(io.files.home(MACHINE)).rejects.toMatchObject({ code: 'busy' })
    // The Agent's commands draw on the same leases.
    await expect(exec('echo alive')).rejects.toThrow('channel limit')
    await terminals.pop()!.close()
    expect(await exec('echo alive')).toContain('alive')
    expect(await io.files.home(MACHINE)).toMatch(/^\//u)
    expect(server.connections()).toBe(1)
  }, 15_000)

  it('reports a lost connection without logging in again', async () => {
    const { server, io, connect } = await setup(transport)
    await connect()
    await writeFile(join(server.root, 'data'), Buffer.alloc(3_000_000))
    const source = await io.files.open({ machineId: MACHINE, path: join(server.root, 'data') })
    const terminal = await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
    const done = expect(terminal.done).rejects.toMatchObject({ code: 'transport' })
    const drained = collect(terminal.output)
    server.cut()
    await done
    await drained
    await expect(source.read(0, 1000)).rejects.toMatchObject({ code: 'transport' })
    await source.close()
    await expect(io.files.home(MACHINE)).rejects.toMatchObject({ code: 'not-connected' })
    await expect(io.terminals.open({ machineId: MACHINE, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'not-connected' })
    expect(server.connections()).toBe(1)
  })

  it('explains a server without usable SFTP', async () => {
    const { io, connect } = await setup(transport, { config: ['Subsystem sftp /bin/echo Welcome to the cluster'] })
    await connect()
    await expect(io.files.home(MACHINE)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('startup files') })
  })

  it('keeps reads and listings fast over a 77 ms link', async () => {
    const { server, io, connect, channels } = await setup(transport, { latencyMs: 38.5 })
    await connect()
    const data = randomBytes(6 * 1024 * 1024)
    await writeFile(join(server.root, 'data'), data)
    await mkdir(join(server.root, 'many'))
    await Promise.all(Array.from({ length: 2000 }, async (_, index) => { await writeFile(join(server.root, 'many', `entry-${index}`), '') }))
    const source = await io.files.open({ machineId: MACHINE, path: join(server.root, 'data') })
    await io.files.home(MACHINE)
    let started = performance.now()
    expect((await collect(source.stream())).equals(data)).toBe(true)
    const pipelined = performance.now() - started

    // The same channel, one 32 KiB request at a time, for 1 MiB.
    started = performance.now()
    const single = (offset: number, length: number) => source.read(offset, length)
    expect(await collect(readPipelined(single, { end: 1024 * 1024, window: () => 1 }))).toHaveLength(1024 * 1024)
    const sequential = performance.now() - started

    const scan = collect(source.stream())
    started = performance.now()
    expect((await io.files.list({ machineId: MACHINE, path: join(server.root, 'many') }, { limit: 5000 })).entries).toHaveLength(2000)
    const listing = performance.now() - started
    await scan
    await source.close()
    const rate = (bytes: number, milliseconds: number) => (bytes / milliseconds / 1000).toFixed(1)
    console.info(`${transport}: pipelined ${rate(data.length, pipelined)} MB/s, one at a time ${rate(1024 * 1024, sequential)} MB/s, 2,000 entries during a scan ${listing.toFixed(0)} ms`)
    expect(pipelined / data.length).toBeLessThan(sequential / (1024 * 1024) / 4)
    expect(listing).toBeLessThan(577)
    expect(await channels.isReady(MACHINE)).toBe(true)
  }, 20_000)
})
