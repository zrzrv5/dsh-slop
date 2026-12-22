import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { machineIdSchema } from '@dsh-slop/core'
import { ChannelRefusedError, type MachineChannels, type SftpChannel } from '../../src/remote-io/channels.ts'
import type { SshConnectionProfile } from '../../src/types.ts'

export const MACHINE = machineIdSchema.parse('018f0000-0000-7000-8000-0000000000b1')
export const SFTP_SERVER = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/openssh/sftp-server'].find(path => process.platform !== 'win32' && existsSync(path))
export const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find(path => process.platform !== 'win32' && existsSync(path))

/** Short, because control socket paths are limited; private to one test. */
export async function temporaryRoot(): Promise<string> {
  return await realpath(await mkdtemp('/tmp/slop-io-'))
}

/** Delay bytes without limiting their rate. */
export function delayed(milliseconds: number): Transform {
  return new Transform({
    highWaterMark: 64 * 1024 * 1024,
    transform(chunk, _encoding, done) { setTimeout(() => { if (!this.destroyed) this.push(chunk) }, milliseconds); done() },
    flush(done) { setTimeout(done, milliseconds) },
  })
}

/** The system's real `sftp-server` over pipes, without SSH. Knobs simulate connection faults. */
export class SftpServerChannels implements MachineChannels {
  readonly state = { ready: true, identity: 'first', maxSessions: 10, latencyMs: 0, opened: 0 }
  readonly sessions = new Set<ChildProcess>()
  constructor(private readonly serverArguments: readonly string[] = []) {}

  async identity() { return this.state.ready ? this.state.identity : undefined }
  async isReady() { return this.state.ready }
  async openShell(): Promise<never> { throw new ChannelRefusedError('No shells here') }
  async openSftp(): Promise<SftpChannel> {
    if (this.sessions.size >= this.state.maxSessions) throw new ChannelRefusedError('refused by peer')
    this.state.opened += 1
    const child = spawn(SFTP_SERVER!, this.serverArguments, { stdio: ['pipe', 'pipe', 'ignore'] })
    this.sessions.add(child)
    const closed = new Promise<{ refused: boolean; detail: string }>(resolve => { child.once('close', () => { this.sessions.delete(child); resolve({ refused: false, detail: '' }) }) })
    const channel = { closed, close: () => { child.kill() } }
    if (this.state.latencyMs === 0) return { ...channel, readable: child.stdout, writable: child.stdin }
    const writable = delayed(this.state.latencyMs)
    writable.pipe(child.stdin)
    child.stdin.on('error', () => undefined)
    return { ...channel, writable, readable: child.stdout.pipe(delayed(this.state.latencyMs)) }
  }
  drop(): void { for (const child of this.sessions) child.kill('SIGKILL') }
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return (server.address() as AddressInfo).port
}

export interface SshdFixture {
  readonly root: string
  readonly home: string
  /** Connections accepted so far. */
  readonly connections: () => number
  readonly profile: SshConnectionProfile
  readonly log: () => string
  /** Cut every connection, like a network loss. */
  cut(): void
  close(): Promise<void>
}

/** An unprivileged loopback `sshd` with throwaway keys, reached through a relay that can add latency. */
export async function startSshd(root: string, options: { readonly latencyMs?: number; readonly config?: readonly string[] } = {}): Promise<SshdFixture> {
  const home = join(root, 'home')
  await mkdir(home)
  // An empty profile keeps interactive shells from the developer's own files and first-run questions.
  for (const name of ['.zshrc', '.bash_profile', '.profile', '.hushlogin']) await writeFile(join(home, name), '')
  for (const name of ['host', 'user']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, name)])
  const probe = createServer()
  const port = await listen(probe)
  await new Promise(resolve => { probe.close(resolve) })
  await writeFile(join(root, 'sshd_config'), [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${join(root, 'host')}`, `AuthorizedKeysFile ${join(root, 'user.pub')}`,
    'UsePAM no', 'StrictModes no', 'PidFile none', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
    `SetEnv HOME=${home} SHELL=/bin/sh PS1=ready> LC_ALL=${process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'}`,
    ...(options.config ?? []),
    ...(options.config?.some(line => line.startsWith('Subsystem')) === true ? [] : [`Subsystem sftp ${SFTP_SERVER}`]),
  ].join('\n') + '\n')
  const daemon = spawn(SSHD!, ['-D', '-e', '-f', join(root, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  daemon.stderr.on('data', data => { log += data })

  const sockets = new Set<Socket>()
  let connections = 0
  const relay = createServer(client => {
    connections += 1
    const server = connect(port, '127.0.0.1')
    for (const [from, to] of [[client, server], [server, client]] as const) {
      sockets.add(from)
      from.setNoDelay(true)
      from.on('error', () => undefined)
      from.on('close', () => { sockets.delete(from); to.destroy() })
      if (options.latencyMs === undefined) from.pipe(to)
      else from.pipe(delayed(options.latencyMs)).pipe(to)
    }
  })
  const relayPort = await listen(relay)
  for (let attempt = 0; !log.includes('Server listening'); attempt++) {
    if (attempt > 100 || daemon.exitCode !== null) throw new Error(`sshd did not start: ${log}`)
    await new Promise(resolve => { setTimeout(resolve, 50) })
  }
  const [type, key] = (await readFile(join(root, 'host.pub'), 'utf8')).split(' ')
  const knownHosts = join(root, 'known_hosts')
  await writeFile(knownHosts, `[127.0.0.1]:${relayPort} ${type} ${key!.trim()}\n`)
  return {
    root, home, connections: () => connections, log: () => log,
    profile: {
      machineId: MACHINE, revision: 1, alias: `${userInfo().username}@127.0.0.1`, port: relayPort, localKeyFilePath: join(root, 'user'),
      trust: { mode: 'user-known-hosts', expectedFingerprints: [], appKnownHostsPath: knownHosts },
      ownership: 'app-managed', connectTimeoutSeconds: 10, keepaliveSeconds: 30, idleTimeoutSeconds: 3600, concurrencyLimit: 8,
    },
    cut: () => { for (const socket of sockets) socket.destroy() },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => { relay.close(resolve) })
      if (daemon.exitCode === null) await new Promise(resolve => { daemon.once('exit', resolve); daemon.kill() })
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** DSH's own local subprocess provider, including its terminal, as the Host runs it. */
export async function localSubprocess(): Promise<{ readonly runtime: SubprocessRuntime; close(): Promise<void> }> {
  const root = createRequire(new URL('../../../../package.json', import.meta.url))
  const dsh = createRequire(root.resolve('@deepseek-ai/dsh/package.json'))
  const { Context } = await import(dsh.resolve('@deepseek-ai/cordis')) as { Context: new () => { plugin(plugin: unknown): Promise<{ dispose(): Promise<void> }>; subprocess: SubprocessRuntime } }
  const provider = await import(dsh.resolve('@deepseek-ai/dsh-subprocess-local')) as { default: unknown }
  const context = new Context()
  const fiber = await context.plugin(provider.default)
  return { runtime: context.subprocess, close: async () => { await fiber.dispose() } }
}

export async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = []
  for await (const chunk of chunks) parts.push(chunk)
  return Buffer.concat(parts)
}
