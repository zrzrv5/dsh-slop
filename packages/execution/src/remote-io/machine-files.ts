import { randomUUID } from 'node:crypto'
import { machineIdSchema, type MachineId } from '@dsh-slop/core'
import { MachineIoError, type ByteSource, type DirectoryPage, type FileEntry, type FileVersion, type MachineFiles, type MachineIoErrorCode, type MachinePath, type TextFile } from '@dsh-slop/workbench-contract'
import { abortable, abortedError, throwIfAborted } from './abort.ts'
import { hasStatus, toMachineIoError } from './errors.ts'
import { contentDigest, DIGEST_LIMIT_BYTES, entryKind, fileStat, fileVersion, needsDigest, observe, readStable, remoteState, remoteStateIfExists, requireFile, type RemoteState } from './file-state.ts'
import { readPipelined, readRange, READ_WINDOW } from './pipelined-read.ts'
import { childPath, decodeRemoteName, displayPath, encodeRemoteName, remoteBasename, remotePathBytes } from './remote-path.ts'
import { replaceFile } from './replace-file.ts'
import { OpenFlag, SftpStatus, SftpStatusError, type SftpClient, type SftpName } from './sftp-client.ts'
import type { ChannelRole, PinnedClient, SftpPool } from './sftp-pool.ts'
import { decodeText, encodeText } from './text-content.ts'

const DEFAULT_PAGE_ENTRIES = 1000
const MAX_PAGE_ENTRIES = 5000
const MAX_DIRECTORY_ENTRIES = 250_000
const READDIR_WINDOW = 32
const LISTING_TTL_MS = 60_000
const MAX_LISTINGS = 8
const DEFAULT_TEXT_BYTES = 4 * 1024 * 1024
const MAX_TEXT_BYTES = 32 * 1024 * 1024
const MAX_READ_BYTES = 512 * 1024 * 1024
/** Leaves room for listings when one channel carries everything. */
const SHARED_READ_WINDOW = 8
const REMEMBERED_DIGESTS = 256

interface Listing {
  readonly id: string
  readonly entries: readonly SftpName[]
  readonly expires: number
}

const optional = (signal?: AbortSignal): { signal?: AbortSignal } => signal === undefined ? {} : { signal }

/** {@link MachineFiles} over the pooled SFTP channels; the same code serves OpenSSH and `ssh2`. */
export class SftpMachineFiles implements MachineFiles {
  private readonly listings = new Map<string, Listing>()
  /** Contents of files too large for a digest in their version, as last read or written here. */
  private readonly digests = new Map<string, string>()
  /** Temporary files whose removal failed with their channel. */
  private readonly leftovers = new Map<MachineId, Set<string>>()

  constructor(private readonly pool: SftpPool) {}

  async home(machineId: string, signal?: AbortSignal): Promise<string> {
    return await this.run({ machineId, path: '/' }, 'browse', signal, { code: 'unsupported', message: 'The Machine did not report a home directory.' },
      async client => decodeRemoteName(await abortable(client.realpath(Buffer.from('.')), signal)))
  }

  async list(target: MachinePath, options: { readonly cursor?: string; readonly limit?: number; readonly signal?: AbortSignal } = {}): Promise<DirectoryPage> {
    const { signal } = options
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? DEFAULT_PAGE_ENTRIES)), MAX_PAGE_ENTRIES)
    const after = options.cursor === undefined ? undefined : parseCursor(options.cursor)
    return await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not list ${displayPath(target.path)}.` }, async (client, path) => {
      const key = `${target.machineId}\0${target.path}`
      const kept = after === undefined ? undefined : this.listings.get(`${key}\0${after.id}`)
      const listing = kept !== undefined && kept.expires > Date.now() ? kept
        : { id: randomUUID(), entries: await readDirectory(client, path, target.path, signal), expires: Date.now() + LISTING_TTL_MS }
      // The cursor names the last entry, so paging survives a listing that is no longer kept.
      const start = after === undefined ? 0 : firstAfter(listing.entries, after.name)
      const page = listing.entries.slice(start, start + limit)
      const more = start + page.length < listing.entries.length
      if (more) this.keepListing(`${key}\0${listing.id}`, listing)
      return {
        path: target.path,
        entries: await Promise.all(page.map(async entry => await fileEntry(client, path, entry, signal))),
        ...(more ? { nextCursor: formatCursor(listing.id, page.at(-1)!.name) } : {}),
      }
    })
  }

  async stat(target: MachinePath, signal?: AbortSignal, { brief = false }: { readonly brief?: boolean } = {}) {
    return await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not inspect ${displayPath(target.path)}.` }, async (client, path) => {
      const { state, version } = await observe(client, path, signal)
      return fileStat(target.path, state, version)
    }, brief)
  }

  async open(target: MachinePath, signal?: AbortSignal): Promise<ByteSource> {
    const failure = { code: 'unsupported', message: `The Machine could not open ${displayPath(target.path)}.` } as const
    const path = remotePathBytes(target.path)
    const pinned = await this.pin(target.machineId, 'bulk', signal)
    try {
      const { client } = pinned
      const state = await remoteState(client, path, signal)
      requireFile(state, target.path)
      const handle = await abortable(client.open(path, OpenFlag.read), signal, late => client.discardHandle(late))
      try {
        // The handle, not the path, decides which file this source reads.
        let attributes = await abortable(client.fstat(handle), signal)
        let digest: string | undefined
        if ((attributes.size ?? 0) <= DIGEST_LIMIT_BYTES) {
          const content = await readStable(client, handle, Number.MAX_SAFE_INTEGER, signal)
          attributes = content.attributes
          if ((attributes.size ?? 0) <= DIGEST_LIMIT_BYTES) digest = contentDigest(content.bytes)
        }
        const opened: RemoteState = { ...state, target: attributes }
        return new SftpByteSource(remoteBasename(target.path), attributes.size ?? 0, fileVersion(opened, digest), pinned, handle, target.path)
      } catch (error) { client.discardHandle(handle); throw error }
    } catch (error) {
      pinned.release()
      throw toMachineIoError(error, target.path, failure)
    }
  }

  async readText(target: MachinePath, options: { readonly maxBytes?: number; readonly signal?: AbortSignal } = {}): Promise<TextFile> {
    const { signal } = options
    const limit = Math.min(options.maxBytes ?? DEFAULT_TEXT_BYTES, MAX_TEXT_BYTES)
    return await this.run(target, 'bulk', signal, { code: 'unsupported', message: `The Machine could not read ${displayPath(target.path)}.` }, async (client, path) => {
      const { bytes, version } = await this.readWhole(client, target, path, limit, signal)
      return { ...decodeText(bytes), version }
    })
  }

  async writeText(target: MachinePath, file: Omit<TextFile, 'version'>, expected: FileVersion | null, signal?: AbortSignal) {
    const content = encodeText(file)
    if (content.byteLength > MAX_TEXT_BYTES) throw new MachineIoError('too-large', `The text is ${content.byteLength} bytes; the limit is ${MAX_TEXT_BYTES}.`)
    return await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not save ${displayPath(target.path)}.` }, async (client, path, machineId) => {
      const removeLater = (leftover: Buffer): void => { this.removeLater(machineId, leftover) }
      const stale = (): MachineIoError => new MachineIoError('stale-version', `${displayPath(target.path)} changed since it was read; nothing was written.`)
      if (expected === null) {
        if (await remoteStateIfExists(client, path, signal) !== undefined) throw new MachineIoError('already-exists', `${displayPath(target.path)} already exists.`)
        await replaceFile({ client, path, content, existing: undefined, verify: async () => undefined, removeLater, ...optional(signal) })
      } else {
        const current = await remoteStateIfExists(client, path, signal)
        if (current === undefined) throw stale()
        const existing = requireFile(current, target.path)
        const known = this.digests.get(digestKey(target, expected))
        const version = needsDigest(current) || known === undefined ? (await observe(client, path, signal)).version : (await this.readWhole(client, target, path, MAX_TEXT_BYTES, signal, known)).version
        if (version !== expected) throw stale()
        await replaceFile({
          client, content, existing, removeLater, ...optional(signal),
          path: current.kind === 'symlink' ? await abortable(client.realpath(path), signal) : path,
          verify: async () => { if ((await observe(client, path, signal)).version !== expected) throw stale() },
        })
      }
      // The save is done, so its result is reported even if the caller cancels now.
      const state = await remoteState(client, path)
      const version = fileVersion(state, needsDigest(state) ? contentDigest(content) : undefined)
      if (!needsDigest(state)) this.rememberDigest(target, version, contentDigest(content))
      return fileStat(target.path, state, version)
    })
  }

  async createDirectory(target: MachinePath, signal?: AbortSignal): Promise<void> {
    await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not create ${displayPath(target.path)}.` }, async (client, path) => {
      try { await abortable(client.mkdir(path), signal) } catch (error) {
        if (hasStatus(error, SftpStatus.failure) && await remoteStateIfExists(client, path, signal) !== undefined) throw alreadyExists(target.path, error)
        throw error
      }
    })
  }

  async rename(target: MachinePath, destination: string, signal?: AbortSignal): Promise<void> {
    const to = remotePathBytes(destination)
    await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not rename ${displayPath(target.path)}. The destination may be on another file system.` }, async (client, from) => {
      await abortable(client.lstat(from), signal)
      // Some servers replace silently, so look first. The rename itself also refuses on OpenSSH.
      if (await remoteStateIfExists(client, to, signal) !== undefined) throw alreadyExists(destination)
      throwIfAborted(signal)
      try { await client.rename(from, to) } catch (error) {
        if (hasStatus(error, SftpStatus.failure) && await remoteStateIfExists(client, to) !== undefined) throw alreadyExists(destination, error)
        throw error
      }
    })
  }

  async remove(target: MachinePath, expected: FileVersion, signal?: AbortSignal): Promise<void> {
    await this.run(target, 'browse', signal, { code: 'unsupported', message: `The Machine could not remove ${displayPath(target.path)}.` }, async (client, path) => {
      const { state, version } = await observe(client, path, signal)
      if (version !== expected) throw new MachineIoError('stale-version', `${displayPath(target.path)} changed since it was inspected; nothing was removed.`)
      throwIfAborted(signal)
      if (state.kind === 'directory') {
        try { await client.rmdir(path) } catch (error) {
          // SFTP v3 has no status for this, so ask what is inside.
          if (hasStatus(error, SftpStatus.failure) && (await readDirectory(client, path, target.path)).length > 0) throw new MachineIoError('not-empty', `${displayPath(target.path)} is not empty.`, { cause: error })
          throw error
        }
      }
      else if (state.kind === 'other') throw new MachineIoError('unsupported', `${displayPath(target.path)} is not a file, link or directory.`)
      else await client.remove(path)
    })
  }

  close(): void {
    this.listings.clear()
    this.digests.clear()
  }

  private async run<T>(target: MachinePath, role: ChannelRole, signal: AbortSignal | undefined, generic: { readonly code: MachineIoErrorCode; readonly message: string }, operation: (client: SftpClient, path: Buffer, machineId: MachineId) => Promise<T>, brief = false): Promise<T> {
    const path = remotePathBytes(target.path)
    try {
      const pinned = await this.pin(target.machineId, role, signal, brief)
      try { return await operation(pinned.client, path, machineIdSchema.parse(target.machineId)) } finally { pinned.release() }
    } catch (error) { throw toMachineIoError(error, target.path, generic) }
  }

  private async pin(machineIdText: string, role: ChannelRole, signal?: AbortSignal, brief = false): Promise<PinnedClient> {
    const parsed = machineIdSchema.safeParse(machineIdText)
    if (!parsed.success) throw new MachineIoError('not-connected', 'There is no such Machine.')
    try {
      const pinned = await this.pool.pin(parsed.data, role, { signal, brief })
      this.removeLeftovers(parsed.data, pinned.client)
      return pinned
    } catch (error) { throw toMachineIoError(error, '/', { code: 'transport', message: 'The Machine did not open SFTP.' }) }
  }

  private async readWhole(client: SftpClient, target: MachinePath, path: Buffer, limit: number, signal?: AbortSignal, expectedDigest?: string): Promise<{ readonly bytes: Uint8Array; readonly version: FileVersion }> {
    const state = await remoteState(client, path, signal)
    const { size = 0 } = requireFile(state, target.path)
    if (size > limit) throw new MachineIoError('too-large', `${displayPath(target.path)} is ${size} bytes; the limit is ${limit}.`)
    const handle = await abortable(client.open(path, OpenFlag.read), signal, late => client.discardHandle(late))
    try {
      const { bytes, attributes } = await readStable(client, handle, limit, signal)
      const opened: RemoteState = { ...state, target: attributes }
      const digest = contentDigest(bytes)
      const version = fileVersion(opened, needsDigest(opened) ? digest : undefined)
      if (expectedDigest !== undefined && digest !== expectedDigest) throw new MachineIoError('stale-version', `${displayPath(target.path)} changed since it was read; nothing was written.`)
      if (!needsDigest(opened)) this.rememberDigest(target, version, digest)
      return { bytes, version }
    } finally { client.discardHandle(handle) }
  }

  private rememberDigest(target: MachinePath, version: FileVersion, digest: string): void {
    const key = digestKey(target, version)
    this.digests.delete(key)
    this.digests.set(key, digest)
    if (this.digests.size > REMEMBERED_DIGESTS) this.digests.delete(this.digests.keys().next().value!)
  }

  private keepListing(key: string, listing: Listing): void {
    this.listings.delete(key)
    for (const [other, { expires }] of this.listings) if (expires <= Date.now()) this.listings.delete(other)
    this.listings.set(key, listing)
    if (this.listings.size > MAX_LISTINGS) this.listings.delete(this.listings.keys().next().value!)
  }

  private removeLater(machineId: MachineId, path: Buffer): void {
    const paths = this.leftovers.get(machineId) ?? new Set()
    this.leftovers.set(machineId, paths.add(decodeRemoteName(path)))
    // The connection may still be fine even though this channel is not.
    void this.pin(machineId, 'browse').then(pinned => pinned.release(), () => undefined)
  }

  private removeLeftovers(machineId: MachineId, client: SftpClient): void {
    const paths = this.leftovers.get(machineId)
    if (paths === undefined) return
    this.leftovers.delete(machineId)
    for (const path of paths) {
      void client.remove(encodeRemoteName(path)).catch((error: unknown) => {
        if (!(error instanceof SftpStatusError)) this.leftovers.set(machineId, (this.leftovers.get(machineId) ?? new Set()).add(path))
      })
    }
  }
}

class SftpByteSource implements ByteSource {
  private readonly lifetime = new AbortController()

  constructor(readonly name: string, readonly size: number, readonly version: FileVersion, private readonly pinned: PinnedClient, private readonly handle: Buffer, private readonly path: string) {}

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw new RangeError('A read needs a non-negative integer offset and length.')
    const expected = Math.max(0, Math.min(length, this.size - offset))
    if (expected > MAX_READ_BYTES) throw new MachineIoError('too-large', 'One read may not exceed 512 MiB; use a stream.')
    return await this.guard(async () => {
      const bytes = await readRange(this.readAt, offset, expected, { signal: this.signal(signal), window: this.window })
      if (bytes.byteLength < expected) throw this.shortened()
      return bytes
    })
  }

  async* stream(options: { readonly start?: number; readonly end?: number; readonly signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array, void, void> {
    const start = Math.max(0, options.start ?? 0), end = Math.min(options.end ?? this.size, this.size)
    if (start >= end) return
    const chunks = readPipelined(this.readAt, { start, end, window: this.window, signal: this.signal(options.signal) })
    let delivered = 0
    try {
      while (true) {
        const result = await this.guard(async () => await chunks.next())
        if (result.done === true) break
        delivered += result.value.byteLength
        yield result.value
      }
    } finally { await chunks.return() }
    if (delivered < end - start) throw this.shortened()
  }

  async close(): Promise<void> {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort(new Error('The file was closed.'))
    this.pinned.client.discardHandle(this.handle)
    this.pinned.release()
  }

  private readonly window = (): number => this.pinned.shared ? SHARED_READ_WINDOW : READ_WINDOW
  private readonly readAt = async (offset: number, length: number): Promise<Uint8Array> => await this.pinned.client.read(this.handle, offset, length)

  private signal(signal?: AbortSignal): AbortSignal {
    if (this.lifetime.signal.aborted) throw abortedError(this.lifetime.signal)
    return signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
  }

  private shortened(): MachineIoError {
    return new MachineIoError('stale-version', `${displayPath(this.path)} became shorter while it was open.`)
  }

  private async guard<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() } catch (error) { throw toMachineIoError(error, this.path, { code: 'transport', message: `The Machine could not read ${displayPath(this.path)}.` }) }
  }
}

function digestKey(target: MachinePath, version: FileVersion): string {
  return `${target.machineId}\0${target.path}\0${version}`
}

function alreadyExists(path: string, cause?: unknown): MachineIoError {
  return new MachineIoError('already-exists', `${displayPath(path)} already exists.`, { cause })
}

/** All entries sorted by name bytes. Several requests overlap, so a long listing costs few round trips. */
async function readDirectory(client: SftpClient, path: Buffer, shown: string, signal?: AbortSignal): Promise<readonly SftpName[]> {
  let handle: Buffer
  try { handle = await abortable(client.opendir(path), signal, late => client.discardHandle(late)) } catch (error) {
    // The server reports a non-directory as a missing file.
    if (error instanceof SftpStatusError) {
      const state = await remoteStateIfExists(client, path, signal)
      if (state?.target !== undefined && entryKind(state.target) !== 'directory') throw new MachineIoError('not-a-directory', `${displayPath(shown)} is not a directory.`, { cause: error })
    }
    throw error
  }
  try {
    const entries: SftpName[] = []
    let ended = false
    const reader = async (): Promise<void> => {
      while (!ended) {
        throwIfAborted(signal)
        const batch = await client.readdir(handle)
        if (batch === undefined) { ended = true; return }
        for (const entry of batch) if (!(entry.name[0] === 0x2e && (entry.name.length === 1 || (entry.name.length === 2 && entry.name[1] === 0x2e)))) entries.push(entry)
        if (entries.length > MAX_DIRECTORY_ENTRIES) { ended = true; throw new MachineIoError('too-large', `${displayPath(shown)} has more than ${MAX_DIRECTORY_ENTRIES} entries.`) }
      }
    }
    await abortable(Promise.all(Array.from({ length: READDIR_WINDOW }, reader)), signal)
    return entries.sort((left, right) => Buffer.compare(left.name, right.name))
  } finally { client.discardHandle(handle) }
}

async function fileEntry(client: SftpClient, directory: Buffer, entry: SftpName, signal?: AbortSignal): Promise<FileEntry> {
  const path = childPath(directory, entry.name)
  let own = entry.attributes
  if (own.mode === undefined) own = await client.lstat(path).catch((error: unknown) => { if (error instanceof SftpStatusError) return own; throw error })
  const kind = entryKind(own)
  const target = kind === 'symlink' ? await client.stat(path).catch((error: unknown) => { if (error instanceof SftpStatusError) return undefined; throw error }) : undefined
  throwIfAborted(signal)
  const shown = target ?? own
  return {
    name: decodeRemoteName(entry.name), kind,
    ...(kind === 'symlink' ? { target: target === undefined ? 'missing' as const : entryKind(target) } : {}),
    size: shown.size ?? 0, modifiedAt: (shown.mtime ?? 0) * 1000, mode: (shown.mode ?? 0) & 0o7777,
  }
}

/** Index of the first entry sorted after `name`. */
function firstAfter(entries: readonly SftpName[], name: Buffer): number {
  let low = 0, high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (Buffer.compare(entries[middle]!.name, name) <= 0) low = middle + 1
    else high = middle
  }
  return low
}

function formatCursor(id: string, last: Buffer): string { return `${id}.${last.toString('base64url')}` }
function parseCursor(cursor: string): { readonly id: string; readonly name: Buffer } {
  const match = /^([0-9a-f-]{36})\.([\w-]+)$/u.exec(cursor)
  if (match === null) throw new MachineIoError('unsupported', 'The listing cursor is invalid.')
  return { id: match[1]!, name: Buffer.from(match[2]!, 'base64url') }
}
