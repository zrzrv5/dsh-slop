import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { LOCAL_OWNER_PRINCIPAL_ID as OWNER } from '@dsh-slop/core'
import { MachineTransferService } from '../../src/machine-transfer-service.ts'
import { nativeAlgorithms } from '../../src/native-ssh-algorithms.ts'
import { nativeSftpTransfer } from '../../src/native-sftp-transfer.ts'
import { NativeSshBroker } from '../../src/native-ssh-broker.ts'
import { DshProcessDriver } from '../../src/process-driver.ts'
import { createMachineIo, NativeChannels, OpenSshChannels, type MachineIo } from '../../src/remote-io/index.ts'
import { OpenSshBroker, SessionLimitError } from '../../src/ssh-broker.ts'
import { renewReadyConnections } from '../../src/ssh-keepalive.ts'
import type { AuthFlowSeam, CapturedProcess, SshConnectionProfile } from '../../src/types.ts'
import { localSubprocess, MACHINE, SFTP_SERVER, SSHD, startSshd, temporaryRoot, type SshdFixture } from './fixtures.ts'

const authFlows = { begin: async () => { throw new Error('No sign-in may start') } } as unknown as AuthFlowSeam
const REFUSAL = 'mux_client_request_session: session request failed: Session open refused by peer'
let subprocess: Awaited<ReturnType<typeof localSubprocess>>
const closers: (() => Promise<void>)[] = []

interface Setup {
  readonly server: SshdFixture
  readonly broker: OpenSshBroker | NativeSshBroker
  readonly io: MachineIo
  readonly transfers: MachineTransferService
  connect(): Promise<void>
  /** Make every further login fail, as on a Machine that would ask for a second factor. */
  forbidLogin(): Promise<void>
  run(command: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CapturedProcess>
  /** Lines the commands appended to a file on the server, one per actual start. */
  starts(): Promise<string[]>
}

async function setup(transport: 'openssh' | 'ssh2', maxSessions: number, overrides: Partial<SshConnectionProfile> = {}): Promise<Setup> {
  const root = await temporaryRoot()
  const server = await startSshd(root, { config: [`MaxSessions ${maxSessions}`] })
  const profiles = { get: async () => ({ ...server.profile, ...overrides }) }
  const driver = new DshProcessDriver(subprocess.runtime)
  const openssh = new OpenSshBroker(profiles, driver, join(root, 's'), root, authFlows)
  const native = new NativeSshBroker(profiles, async profile => ({
    host: '127.0.0.1', port: profile.port!, username: profile.alias.split('@')[0]!, identityFiles: [profile.localKeyFilePath!], knownHostsFiles: [profile.trust.appKnownHostsPath!], algorithms: nativeAlgorithms(() => undefined),
  }), authFlows, root)
  const broker = transport === 'ssh2' ? native : openssh
  const io = createMachineIo(transport === 'ssh2' ? new NativeChannels(native) : new OpenSshChannels({ broker: openssh, subprocess: subprocess.runtime, cwd: root }), { quietStartMs: 1500 })
  broker.releaseIdleSessions = io.releaseIdle
  const transfers = new MachineTransferService({ broker, subprocess: subprocess.runtime, cwd: root, ...(transport === 'ssh2' ? { nativeTransfer: nativeSftpTransfer(native) } : {}) })
  await writeFile(join(root, 'starts'), '')
  closers.push(async () => { await io.close(); await transfers.close(); await openssh.close(); await native.close(); await driver.close(); await server.close() })
  return {
    server, broker, io, transfers,
    connect: async () => { await broker.release((await broker.connect(MACHINE, OWNER)).id, OWNER) },
    forbidLogin: async () => { await writeFile(join(root, 'user.pub'), '') },
    run: async (command, options = {}) => {
      const lease = await broker.connect(MACHINE, OWNER)
      try { return await broker.run(lease.id, [`echo start >> ${join(root, 'starts')}; ${command}`], undefined, options.timeoutMs ?? 20_000, 65_536, options.signal) } finally { await broker.release(lease.id, OWNER) }
    },
    starts: async () => (await readFile(join(root, 'starts'), 'utf8')).split('\n').filter(Boolean),
  }
}

/** End the master without telling the broker. Returns its socket path. */
async function vanish(server: SshdFixture, broker: OpenSshBroker | NativeSshBroker): Promise<string> {
  const lease = await broker.connect(MACHINE, OWNER)
  const socketPath = broker.requireLease(lease.id).socketPath!
  await broker.release(lease.id, OWNER)
  server.cut()
  await vi.waitFor(() => { expect(existsSync(socketPath)).toBe(false) }, { timeout: 5_000 })
  return socketPath
}

const stdout = (result: CapturedProcess): string => Buffer.from(result.stdout).toString()

describe.skipIf(SSHD === undefined || SFTP_SERVER === undefined)('a server that limits sessions per connection', () => {
  beforeAll(async () => { subprocess = await localSubprocess() })
  afterAll(async () => { await subprocess.close() })
  afterEach(async () => { for (const close of closers.splice(0)) await close() })

  describe.each(['openssh', 'ssh2'] as const)('%s', transport => {
    it.each([2, 3])('runs a command beside a terminal and idle file access (MaxSessions %i)', async maxSessions => {
      const { server, io, connect, forbidLogin, run, starts } = await setup(transport, maxSessions)
      await connect()
      await forbidLogin()
      await writeFile(join(server.root, 'data'), Buffer.alloc(100_000))
      await io.files.list({ machineId: MACHINE, path: server.root })
      const source = await io.files.open({ machineId: MACHINE, path: join(server.root, 'data') })
      await source.close()
      const terminal = await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
      await io.files.list({ machineId: MACHINE, path: server.root })
      expect(stdout(await run('echo ran'))).toBe('ran\n')
      await terminal.write(Buffer.from('exit 7\r'))
      await expect(terminal.done).resolves.toMatchObject({ exitCode: 7 })
      expect(await starts()).toHaveLength(1)
      expect(server.connections()).toBe(1)
    })

    it.each([1, 2, 3])('runs several commands at once, each exactly once (MaxSessions %i)', async maxSessions => {
      const { server, connect, forbidLogin, run, starts } = await setup(transport, maxSessions)
      await connect()
      await forbidLogin()
      const results = await Promise.all(Array.from({ length: 5 }, async (_, index) => stdout(await run(`sleep 0.2; echo ${index}`))))
      expect(results).toEqual(['0\n', '1\n', '2\n', '3\n', '4\n'])
      expect(await starts()).toHaveLength(5)
      expect(server.connections()).toBe(1)
    }, 20_000)

    it('names the limit, keeps the connection ready and recovers', async () => {
      const { server, broker, io, connect, forbidLogin, run, starts } = await setup(transport, 1)
      await connect()
      await forbidLogin()
      const terminal = await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
      const failure = await run('echo ran', { timeoutMs: transport === 'openssh' ? 30_000 : 1_500 }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(SessionLimitError)
      expect(failure).toMatchObject({ code: 'CONNECTION_UNAVAILABLE', message: expect.stringMatching(/connected.*no further session.*Close a terminal/u) })
      expect(broker.status(MACHINE)).toMatchObject({ state: 'ready' })
      expect(broker.status(MACHINE).message).toBeUndefined()
      await renewReadyConnections(broker, AbortSignal.timeout(700))
      expect(broker.status(MACHINE).state).toBe('ready')
      expect(await starts()).toEqual([])
      await terminal.close()
      expect(stdout(await run('echo ran'))).toBe('ran\n')
      expect(server.connections()).toBe(1)
    }, 25_000)

    it('stops waiting at the deadline or on cancellation', async () => {
      const { server, io, connect, forbidLogin, run, starts } = await setup(transport, 1)
      await connect()
      await forbidLogin()
      await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
      let started = performance.now()
      // The deadline can end the wait between two attempts or during one.
      const late = await run('echo ran', { timeoutMs: 900 }).catch((error: unknown) => error)
      if (!(late instanceof SessionLimitError)) expect(late).toMatchObject({ timedOut: true })
      expect(performance.now() - started).toBeLessThan(1_500)
      const controller = new AbortController()
      setTimeout(() => { controller.abort(new Error('caller stopped')) }, 500)
      started = performance.now()
      await expect(run('echo ran', { signal: controller.signal })).rejects.toThrow('caller stopped')
      expect(performance.now() - started).toBeLessThan(1_500)
      expect(await starts()).toEqual([])
    })

    it('copies files once a session is free, and otherwise names the limit', async () => {
      const { server, io, transfers, connect, forbidLogin } = await setup(transport, 1)
      await connect()
      await forbidLogin()
      const data = Buffer.alloc(200_000, 'x')
      await writeFile(join(server.root, 'data'), data)
      const remote = (name: string) => ({ kind: 'machine' as const, machineId: MACHINE, path: join(server.root, name) })
      const local = (name: string) => ({ kind: 'local' as const, path: join(server.root, name) })
      await io.files.list({ machineId: MACHINE, path: server.root })
      await expect(transfers.transfer({ source: local('data'), destination: remote('up') })).resolves.toMatchObject({ exitCode: 0 })
      await io.files.list({ machineId: MACHINE, path: server.root })
      await expect(transfers.transfer({ source: remote('data'), destination: local('down') })).resolves.toMatchObject({ exitCode: 0 })
      for (const name of ['up', 'down']) expect((await readFile(join(server.root, name))).equals(data)).toBe(true)
      const terminal = await io.terminals.open({ machineId: MACHINE, cwd: server.root, cols: 80, rows: 24 })
      await expect(transfers.transfer({ source: local('data'), destination: remote('late'), timeoutMs: 1_500 })).rejects.toBeInstanceOf(SessionLimitError)
      await expect(readFile(join(server.root, 'late'))).rejects.toMatchObject({ code: 'ENOENT' })
      await terminal.close()
      expect(server.connections()).toBe(1)
    }, 25_000)

    it('never repeats a command whose connection dies while it runs', async () => {
      const { server, broker, connect, run, starts } = await setup(transport, 3)
      await connect()
      const failed = expect(run('sleep 5')).rejects.toThrow('may have run')
      await vi.waitFor(async () => { expect(await starts()).toHaveLength(1) }, { timeout: 5_000 })
      server.cut()
      await failed
      expect(broker.status(MACHINE).state).toBe('stale')
      expect(server.connections()).toBe(1)
      expect(await starts()).toHaveLength(1)
      // The next use reconnects, as before.
      expect(stdout(await run('echo ran'))).toBe('ran\n')
      expect(server.connections()).toBe(2)
    })
  })

  it.each([
    ['exits 255', 'exit 255'],
    ['imitates the refusal', `printf '%s\\r\\n' '${REFUSAL}' 'DSH-SLOP: a separate login was prevented, id 00000000-0000-0000-0000-000000000000' >&2; exit 255`],
  ])('starts a command that %s only once', async (_name, command) => {
    const { server, connect, forbidLogin, run, starts } = await setup('openssh', 2)
    await connect()
    await forbidLogin()
    // OpenSSH also uses 255 for its own failures, so the result stays uncertain.
    await expect(run(command)).rejects.toThrow('may have run')
    expect(await starts()).toHaveLength(1)
    expect(stdout(await run('echo ran'))).toBe('ran\n')
    const other = await run(`echo '${REFUSAL}' >&2; exit 3`)
    expect(other.exitCode).toBe(3)
    expect(await starts()).toHaveLength(3)
    expect(server.connections()).toBe(1)
  })

  it('returns exit 255 as an ordinary result over ssh2', async () => {
    const { connect, run, starts } = await setup('ssh2', 2)
    await connect()
    expect(await run(`echo '(SSH) Channel open failure: open failed' >&2; exit 255`)).toMatchObject({ exitCode: 255 })
    expect(await starts()).toHaveLength(1)
  })

  it('reconnects once when the master vanished before the command, or asks for sign-in', async () => {
    const { server, broker, connect, forbidLogin, run, starts } = await setup('openssh', 2)
    await connect()
    await vanish(server, broker)
    expect(broker.status(MACHINE).state).toBe('ready')
    expect(await Promise.all([run('echo a'), run('echo b')].map(async result => stdout(await result)))).toEqual(['a\n', 'b\n'])
    expect(server.connections()).toBe(2)
    await vanish(server, broker)
    await forbidLogin()
    await expect(run('echo c')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(broker.status(MACHINE).state).toBe('auth-required')
    expect(await starts()).toHaveLength(2)
  })

  it('does not repeat a command when the master fails while starting it', async () => {
    const { server, broker, connect, run, starts } = await setup('openssh', 2)
    await connect()
    const socketPath = await vanish(server, broker)
    // A master that accepts the request and dies before it answers. A login is still possible here.
    let requests = 0
    const reply = (...words: number[]): Buffer => { const packet = Buffer.alloc(4 * (words.length + 1)); [4 * words.length, ...words].forEach((word, index) => packet.writeUInt32BE(word, 4 * index)); return packet }
    const master = createServer(client => {
      client.on('error', () => undefined)
      client.write(reply(0x00000001, 4))
      let pending = Buffer.alloc(0)
      client.on('data', data => {
        pending = Buffer.concat([pending, data])
        while (pending.length >= 8 && pending.length >= 4 + pending.readUInt32BE(0)) {
          const type = pending.readUInt32BE(4)
          if (type === 0x10000004) client.write(reply(0x80000005, pending.readUInt32BE(8), process.pid))
          if (type === 0x10000002) { requests += 1; client.destroy(); return }
          pending = pending.subarray(4 + pending.readUInt32BE(0))
        }
      })
    })
    await new Promise<void>(resolve => { master.listen(socketPath, resolve) })
    try { await expect(run('echo ran')).rejects.toThrow('may have run') } finally { await new Promise(resolve => { master.close(resolve) }) }
    expect(requests).toBe(1)
    expect(await starts()).toEqual([])
    expect(server.connections()).toBe(1)
  })

  it('leaves direct access as it was', async () => {
    const { server, connect, run } = await setup('openssh', 1, { ownership: 'direct' })
    await connect()
    expect(await Promise.all([run('sleep 0.2; echo a'), run('echo b')].map(async result => stdout(await result)))).toEqual(['a\n', 'b\n'])
    expect(server.connections()).toBe(3)
  })
})
