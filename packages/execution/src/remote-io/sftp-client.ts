import { MachineIoError } from '@dsh-slop/workbench-contract'
import type { ChannelEnd, SftpChannel } from './channels.ts'
import { ChannelRefusedError } from './channels.ts'
import { abortable } from './abort.ts'

const Packet = {
  init: 1, version: 2, open: 3, close: 4, read: 5, write: 6, lstat: 7, fstat: 8, fsetstat: 10, opendir: 11, readdir: 12,
  remove: 13, mkdir: 14, rmdir: 15, realpath: 16, stat: 17, rename: 18, readlink: 19,
  status: 101, handle: 102, data: 103, name: 104, attrs: 105, extended: 200, extendedReply: 201,
} as const

export const SftpStatus = { ok: 0, eof: 1, noSuchFile: 2, permissionDenied: 3, failure: 4, badMessage: 5, unsupported: 8 } as const
export const OpenFlag = { read: 1, write: 2, create: 8, truncate: 16, exclusive: 32 } as const

/** OpenSSH refuses packets above 256 KiB; allow other servers some slack. */
const MAX_PACKET_BYTES = 1024 * 1024
const HANDSHAKE_TIMEOUT_MS = 20_000

export class SftpStatusError extends Error {
  override readonly name = 'SftpStatusError'
  constructor(readonly status: number, message: string) { super(message) }
}

/** SFTP v3 attributes. Times have one-second resolution. */
export interface SftpAttributes {
  readonly size?: number
  readonly uid?: number
  readonly gid?: number
  readonly mode?: number
  /** Seconds since the epoch. */
  readonly mtime?: number
}

export interface SftpName {
  readonly name: Buffer
  readonly attributes: SftpAttributes
}

export interface SftpSpace {
  readonly freeBytes: number
  readonly freeInodes: number
}

interface Reply { readonly type: number; readonly body: PacketReader }
interface Pending { resolve(reply: Reply): void; reject(error: Error): void }

class PacketReader {
  private offset = 0
  constructor(private readonly bytes: Buffer) {}
  get done(): boolean { return this.offset >= this.bytes.length }
  private take(length: number): Buffer {
    if (this.offset + length > this.bytes.length) throw new MachineIoError('transport', 'The SFTP server sent a malformed packet.')
    return this.bytes.subarray(this.offset, this.offset += length)
  }
  uint8(): number { return this.take(1).readUInt8() }
  uint32(): number { return this.take(4).readUInt32BE() }
  uint64(): number { return Number(this.take(8).readBigUInt64BE()) }
  string(): Buffer { return this.take(this.uint32()) }
  attributes(): SftpAttributes {
    const flags = this.uint32()
    const size = flags & 1 ? this.uint64() : undefined
    const [uid, gid] = flags & 2 ? [this.uint32(), this.uint32()] : []
    const mode = flags & 4 ? this.uint32() : undefined
    const mtime = flags & 8 ? (this.uint32(), this.uint32()) : undefined
    if (flags & 0x8000_0000) for (let count = this.uint32(); count > 0; count--) { this.string(); this.string() }
    return {
      ...(size === undefined ? {} : { size }), ...(uid === undefined ? {} : { uid }), ...(gid === undefined ? {} : { gid }),
      ...(mode === undefined ? {} : { mode }), ...(mtime === undefined ? {} : { mtime }),
    }
  }
}

function uint32(value: number): Buffer { const bytes = Buffer.allocUnsafe(4); bytes.writeUInt32BE(value >>> 0); return bytes }
function uint64(value: number): Buffer { const bytes = Buffer.allocUnsafe(8); bytes.writeBigUInt64BE(BigInt(value)); return bytes }
function string(value: Uint8Array | string): Buffer { const bytes = typeof value === 'string' ? Buffer.from(value) : value; return Buffer.concat([uint32(bytes.byteLength), bytes]) }
function attributes(value: SftpAttributes): Buffer {
  const parts: Buffer[] = []
  let flags = 0
  if (value.uid !== undefined && value.gid !== undefined) { flags |= 2; parts.push(uint32(value.uid), uint32(value.gid)) }
  if (value.mode !== undefined) { flags |= 4; parts.push(uint32(value.mode)) }
  return Buffer.concat([uint32(flags), ...parts])
}

/**
 * SFTP version 3 over one channel. Requests are independent and may overlap; the server
 * answers in any order. Paths and names are bytes. Failures are {@link SftpStatusError}
 * for a refused request and `transport` once the channel is gone.
 */
export class SftpClient {
  readonly extensions = new Map<string, string>()
  private readonly pending = new Map<number, Pending>()
  private readonly outgoing: Buffer[] = []
  private readonly header = Buffer.alloc(4)
  private headerFill = 0
  private packet: Buffer | undefined
  private packetFill = 0
  private nextId = 0
  private failure: Error | undefined
  private onVersion: ((reader: PacketReader) => void) | undefined

  private constructor(private readonly channel: SftpChannel) {
    channel.readable.on('data', (chunk: Buffer) => {
      try { this.receive(chunk) } catch (error) { this.end(error instanceof Error ? error : new Error('Invalid SFTP data')); channel.close() }
    })
    channel.readable.on('error', () => undefined)
    channel.writable.on('error', () => undefined)
    void channel.closed.then(end => this.end(new MachineIoError('transport', `The SFTP channel closed.${end.detail === '' ? '' : ` ${end.detail}`}`)))
  }

  /** Complete the protocol handshake, or close the channel and explain why it is unusable. */
  static async open(channel: SftpChannel, signal?: AbortSignal, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<SftpClient> {
    const client = new SftpClient(channel)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const version = new Promise<void>(resolve => {
        client.onVersion = reader => {
          if (reader.uint32() < 3) throw new MachineIoError('unsupported', 'The Machine offers an SFTP version older than 3.')
          while (!reader.done) client.extensions.set(reader.string().toString('latin1'), reader.string().toString('latin1'))
          resolve()
        }
      })
      const ended = channel.closed.then((end: ChannelEnd) => {
        if (end.refused) throw new ChannelRefusedError(end.detail)
        // A protocol failure recorded while parsing says more than the channel end it caused.
        throw client.failure instanceof MachineIoError && client.failure.code === 'unsupported' ? client.failure
          : new MachineIoError('transport', `The Machine did not start SFTP.${end.detail === '' ? '' : ` ${end.detail}`}`)
      })
      const expired = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new MachineIoError('transport', 'The Machine did not answer the SFTP request in time.')), timeoutMs) })
      channel.writable.write(Buffer.concat([uint32(5), Buffer.from([Packet.init]), uint32(3)]))
      await abortable(Promise.race([version, ended, expired]), signal)
      return client
    } catch (error) {
      channel.close()
      throw error
    } finally { clearTimeout(timer) }
  }

  get usable(): boolean { return this.failure === undefined }

  close(): void {
    this.end(new MachineIoError('transport', 'The SFTP channel was closed.'))
    this.channel.close()
  }

  async realpath(path: Uint8Array): Promise<Buffer> { return (await this.names(Packet.realpath, path))[0]!.name }
  async readlink(path: Uint8Array): Promise<Buffer> { return (await this.names(Packet.readlink, path))[0]!.name }
  async stat(path: Uint8Array): Promise<SftpAttributes> { return this.expect(await this.request(Packet.stat, string(path)), Packet.attrs).attributes() }
  async lstat(path: Uint8Array): Promise<SftpAttributes> { return this.expect(await this.request(Packet.lstat, string(path)), Packet.attrs).attributes() }
  async fstat(handle: Uint8Array): Promise<SftpAttributes> { return this.expect(await this.request(Packet.fstat, string(handle)), Packet.attrs).attributes() }
  async fsetstat(handle: Uint8Array, value: SftpAttributes): Promise<void> { await this.command(Packet.fsetstat, string(handle), attributes(value)) }
  async open(path: Uint8Array, flags: number, mode?: number): Promise<Buffer> {
    return this.expect(await this.request(Packet.open, string(path), uint32(flags), attributes(mode === undefined ? {} : { mode })), Packet.handle).string()
  }
  async opendir(path: Uint8Array): Promise<Buffer> { return this.expect(await this.request(Packet.opendir, string(path)), Packet.handle).string() }
  async closeHandle(handle: Uint8Array): Promise<void> { await this.command(Packet.close, string(handle)) }
  /** Close without waiting; the channel's end closes the handle anyway. */
  discardHandle(handle: Uint8Array): void { void this.closeHandle(handle).catch(() => undefined) }
  async write(handle: Uint8Array, offset: number, data: Uint8Array): Promise<void> { await this.command(Packet.write, string(handle), uint64(offset), string(data)) }
  async remove(path: Uint8Array): Promise<void> { await this.command(Packet.remove, string(path)) }
  async mkdir(path: Uint8Array): Promise<void> { await this.command(Packet.mkdir, string(path), attributes({})) }
  async rmdir(path: Uint8Array): Promise<void> { await this.command(Packet.rmdir, string(path)) }
  /** Standard rename. The protocol requires it to fail when `to` exists. */
  async rename(from: Uint8Array, to: Uint8Array): Promise<void> { await this.command(Packet.rename, string(from), string(to)) }
  /** Atomic replacement; requires the `posix-rename@openssh.com` extension. */
  async posixRename(from: Uint8Array, to: Uint8Array): Promise<void> { await this.command(Packet.extended, string('posix-rename@openssh.com'), string(from), string(to)) }
  async fsync(handle: Uint8Array): Promise<void> { await this.command(Packet.extended, string('fsync@openssh.com'), string(handle)) }

  /** Bytes at `offset`: possibly short, and empty at end of file. */
  async read(handle: Uint8Array, offset: number, length: number): Promise<Uint8Array> {
    const reply = await this.request(Packet.read, string(handle), uint64(offset), uint32(length))
    if (this.atEnd(reply)) return new Uint8Array()
    const data = this.expect(reply, Packet.data).string()
    if (data.length === 0 || data.length > length) throw new MachineIoError('transport', 'The SFTP server returned an invalid read.')
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }

  /** The next batch of directory entries; undefined at the end. */
  async readdir(handle: Uint8Array): Promise<readonly SftpName[] | undefined> {
    const reply = await this.request(Packet.readdir, string(handle))
    return this.atEnd(reply) ? undefined : this.parseNames(reply)
  }

  /** Free space for this account, when the server can tell. */
  async space(path: Uint8Array): Promise<SftpSpace | undefined> {
    if (!this.extensions.has('statvfs@openssh.com')) return undefined
    const body = this.expect(await this.request(Packet.extended, string('statvfs@openssh.com'), string(path)), Packet.extendedReply)
    const [, blockSize = 0, , , freeBlocks = 0, , , freeInodes = 0] = Array.from({ length: 8 }, () => body.uint64())
    return { freeBytes: blockSize * freeBlocks, freeInodes }
  }

  private async names(type: number, path: Uint8Array): Promise<readonly SftpName[]> {
    const names = this.parseNames(await this.request(type, string(path)))
    if (names.length === 0) throw new MachineIoError('transport', 'The SFTP server returned no name.')
    return names
  }

  private parseNames(reply: Reply): readonly SftpName[] {
    const body = this.expect(reply, Packet.name)
    return Array.from({ length: body.uint32() }, () => { const name = body.string(); body.string(); return { name, attributes: body.attributes() } })
  }

  private atEnd(reply: Reply): boolean {
    if (reply.type !== Packet.status) return false
    const { status, message } = this.status(reply)
    if (status === SftpStatus.eof) return true
    throw new SftpStatusError(status, message)
  }

  private async command(type: number, ...parts: readonly Uint8Array[]): Promise<void> {
    const reply = await this.request(type, ...parts)
    if (reply.type !== Packet.status) throw new MachineIoError('transport', 'The SFTP server sent an unexpected reply.')
    const { status, message } = this.status(reply)
    if (status !== SftpStatus.ok) throw new SftpStatusError(status, message)
  }

  private expect(reply: Reply, type: number): PacketReader {
    if (reply.type === type) return reply.body
    if (reply.type !== Packet.status) throw new MachineIoError('transport', 'The SFTP server sent an unexpected reply.')
    const { status, message } = this.status(reply)
    throw new SftpStatusError(status, message)
  }

  private status(reply: Reply): { readonly status: number; readonly message: string } {
    const status = reply.body.uint32()
    const message = reply.body.done ? '' : reply.body.string().toString('utf8').replace(/\p{Cc}/gu, ' ').slice(0, 256)
    return { status, message: message === '' ? `SFTP status ${status}` : message }
  }

  private async request(type: number, ...parts: readonly Uint8Array[]): Promise<Reply> {
    if (this.failure !== undefined) throw this.failure
    do { this.nextId = (this.nextId + 1) >>> 0 } while (this.pending.has(this.nextId))
    const id = this.nextId
    const length = parts.reduce((sum, part) => sum + part.byteLength, 5)
    // Requests made in one turn leave in one write, in order.
    if (this.outgoing.length === 0) queueMicrotask(() => { this.channel.writable.write(Buffer.concat(this.outgoing.splice(0))) })
    this.outgoing.push(uint32(length), Buffer.from([type]), uint32(id), ...parts.map(part => Buffer.from(part.buffer, part.byteOffset, part.byteLength)))
    return await new Promise<Reply>((resolve, reject) => { this.pending.set(id, { resolve, reject }) })
  }

  private receive(chunk: Buffer): void {
    for (let offset = 0; offset < chunk.length && this.failure === undefined;) {
      if (this.packet === undefined) {
        const copied = chunk.copy(this.header, this.headerFill, offset, offset + 4 - this.headerFill)
        this.headerFill += copied
        offset += copied
        if (this.headerFill < 4) return
        const length = this.header.readUInt32BE()
        if (length < 1 || length > MAX_PACKET_BYTES) throw this.notSftp()
        // Not from Node's shared pool: read results are views of this allocation.
        this.packet = Buffer.allocUnsafeSlow(length)
        this.packetFill = this.headerFill = 0
      }
      const copied = chunk.copy(this.packet, this.packetFill, offset)
      this.packetFill += copied
      offset += copied
      if (this.packetFill === this.packet.length) {
        const packet = this.packet
        this.packet = undefined
        this.dispatch(packet)
      }
    }
  }

  private dispatch(packet: Buffer): void {
    const reader = new PacketReader(packet)
    const type = reader.uint8()
    if (this.onVersion !== undefined) {
      if (type !== Packet.version) throw this.notSftp()
      const accept = this.onVersion
      this.onVersion = undefined
      accept(reader)
      return
    }
    const id = reader.uint32()
    const waiting = this.pending.get(id)
    if (waiting === undefined) throw new MachineIoError('transport', 'The SFTP server answered an unknown request.')
    this.pending.delete(id)
    waiting.resolve({ type, body: reader })
  }

  private notSftp(): MachineIoError {
    return this.onVersion === undefined
      ? new MachineIoError('transport', 'The SFTP server sent a malformed packet.')
      : new MachineIoError('unsupported', 'The Machine answered SFTP with other text. Its shell startup files may print output for non-interactive sessions.')
  }

  private end(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    for (const waiting of this.pending.values()) waiting.reject(error)
    this.pending.clear()
  }
}
