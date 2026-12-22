import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { frame, FrameReader, FrameType } from '../launcher/frames.ts'
import { launcherPath, launcherScript } from './launcher-file.ts'
import { MAX_TERMINALS_PER_MACHINE, TerminalSession, type TerminalHost, type TerminalTarget } from './terminal-session.ts'

const PENDING_MS = 60_000
const HELLO_MS = 10_000
/** macOS allows 104 bytes for a socket path, Linux 108. */
const MAX_SOCKET_PATH_BYTES = 100

const dimension = z.number().int().min(1).max(1000).catch(80)
const helloSchema = z.object({ token: z.string(), session: z.string().max(256), cols: dimension, rows: dimension.catch(24) })
const resizeSchema = z.object({ cols: dimension, rows: dimension })

/** Owner-only by its directory on POSIX. Windows has no such directory, so there the token alone admits a launcher. */
async function socketAddress(): Promise<{ readonly path: string; readonly directory?: string }> {
  if (process.platform === 'win32') return { path: `\\\\.\\pipe\\dsh-slop-terminal-${randomBytes(16).toString('hex')}` }
  const make = async (root: string) => { const directory = await mkdtemp(join(root, 'slop-terminal-')); return { path: join(directory, 's'), directory } }
  const preferred = await make(tmpdir())
  if (Buffer.byteLength(preferred.path) <= MAX_SOCKET_PATH_BYTES) return preferred
  await rm(preferred.directory, { recursive: true, force: true })
  return await make('/tmp')
}

/** Accepts launchers on a local socket and gives each one shell on an already connected Machine. */
export class TerminalLauncherHost {
  private readonly token = randomBytes(32).toString('base64url')
  private readonly pending = new Map<string, { readonly target: TerminalTarget; readonly expires: number }>()
  private readonly open = new Map<string, number>()
  private readonly sessions = new Set<TerminalSession>()
  private readonly sockets = new Set<Socket>()
  private server: Server | undefined
  private directory: string | undefined

  constructor(
    private readonly dataRoot: string,
    private readonly machines: Omit<TerminalHost, 'reserve'>,
    private readonly warn: (error: unknown) => void,
  ) {}

  /** The program that DSH offers as a shell. */
  get shellPath(): string { return launcherPath(this.dataRoot) }

  async start(): Promise<void> {
    const { path, directory } = await socketAddress()
    this.directory = directory
    const server = createServer(socket => { this.accept(socket) })
    this.server = server
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
    server.on('error', error => { this.warn(error) })
    if (directory !== undefined) await chmod(path, 0o600)
    await mkdir(dirname(this.shellPath), { recursive: true, mode: 0o700 })
    await writeFile(this.shellPath, launcherScript({ node: process.execPath, program: fileURLToPath(new URL('./machine-terminal.mjs', import.meta.url)), socket: path, token: this.token }), { mode: 0o700 })
    await chmod(this.shellPath, 0o700)
  }

  /** What the Session's next launcher opens. It is used once. */
  prepare(sessionId: string, target: TerminalTarget): void {
    this.pending.set(sessionId, { target, expires: Date.now() + PENDING_MS })
  }

  /** End every shell because the Machine component went away. */
  async machineOff(): Promise<void> {
    await Promise.all([...this.sessions].map(async session => { await session.machineOff() }))
  }

  async close(): Promise<void> {
    await rm(this.shellPath, { force: true })
    for (const session of this.sessions) session.close()
    for (const socket of this.sockets) socket.destroy()
    if (this.server?.listening === true) await new Promise(resolve => { this.server!.close(resolve) })
    if (this.directory !== undefined) await rm(this.directory, { recursive: true, force: true })
  }

  private take(sessionId: string): TerminalTarget | undefined {
    const pending = this.pending.get(sessionId)
    this.pending.delete(sessionId)
    return pending !== undefined && pending.expires > Date.now() ? pending.target : undefined
  }

  private reserve(machineId: string): (() => void) | undefined {
    const count = this.open.get(machineId) ?? 0
    if (count >= MAX_TERMINALS_PER_MACHINE) return undefined
    this.open.set(machineId, count + 1)
    let held = true
    return () => { if (held) { held = false; this.open.set(machineId, this.open.get(machineId)! - 1) } }
  }

  private admits(token: string): boolean {
    const actual = Buffer.from(token), expected = Buffer.from(this.token)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    const reader = new FrameReader()
    let session: TerminalSession | undefined
    const timer = setTimeout(() => { if (session === undefined) socket.destroy() }, HELLO_MS)
    const peer = {
      write: async (data: Uint8Array | string) => {
        if (socket.destroyed || socket.write(frame(FrameType.data, data))) return
        await new Promise<void>(resolve => {
          const settle = (): void => { socket.off('drain', settle); socket.off('close', settle); resolve() }
          socket.on('drain', settle); socket.on('close', settle)
        })
      },
      exit: (code: number) => { if (!socket.destroyed) socket.end(frame(FrameType.exit, JSON.stringify({ code }))) },
    }
    const receive = async (): Promise<void> => {
      for await (const chunk of socket as AsyncIterable<Buffer>) {
        for (const { type, body } of reader.push(chunk)) {
          if (session === undefined) {
            const hello = helloSchema.safeParse(type === FrameType.hello ? JSON.parse(body.toString()) : undefined)
            if (!hello.success || !this.admits(hello.data.token)) return
            session = new TerminalSession({ ...this.machines, reserve: machineId => this.reserve(machineId) }, peer, hello.data)
            this.sessions.add(session)
            void session.run(this.take(hello.data.session)).catch(this.warn)
          } else if (type === FrameType.data) await session.input(body)
          else if (type === FrameType.resize) { const { cols, rows } = resizeSchema.parse(JSON.parse(body.toString())); await session.resize(cols, rows) }
        }
      }
    }
    // A malformed or broken launcher only loses its own terminal.
    socket.on('error', () => undefined)
    void receive().catch(() => undefined).finally(() => {
      clearTimeout(timer)
      if (session !== undefined) { session.close(); this.sessions.delete(session) }
      socket.destroy()
      this.sockets.delete(socket)
    })
  }
}
