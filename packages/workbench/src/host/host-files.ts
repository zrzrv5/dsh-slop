import type { BigIntStats } from 'node:fs'
import { constants, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { MachineIoError, type ByteSource, type DirectoryPage, type EntryKind, type FileEntry, type FileStat, type FileVersion, type MachineIoErrorCode } from '@dsh-slop/workbench-contract'
import type { PlaceFiles } from './trajectory/place.ts'

const CHUNK_BYTES = 1 << 20
const MAX_ENTRIES = 20_000

/** The path does not belong to the Session's workspace, or there is no workspace here. */
export class OutsideWorkspaceError extends Error {
  override readonly name = 'OutsideWorkspaceError'
}

/** The directory that DSH gives a Session, or nothing when no such Session is open. */
export type WorkspaceOf = (sessionId: string, signal?: AbortSignal) => Promise<string | undefined>

/** Windows accepts both separators; everything after this point splits paths at `/`. */
export const withSlashes = (path: string, separator: string = sep): string => separator === '\\' ? path.replaceAll('\\', '/') : path

/** Reads files on the Host, and only those that really lie in the workspace of the Session that asks. */
export class HostFiles implements PlaceFiles {
  constructor(private readonly workspaceOf: WorkspaceOf, private readonly sessionId: string) {}

  /** The absolute path that the Agent means, spelled as the Session spells its workspace. */
  async absolute(path: string, signal?: AbortSignal): Promise<string> { return withSlashes(isAbsolute(path) ? path : join(await this.workspace(signal), path)) }

  async list(path: string, { signal }: { readonly signal?: AbortSignal } = {}): Promise<DirectoryPage> {
    return await this.run(path, async () => {
      const names = await readdir(await this.inside(path, signal))
      if (names.length > MAX_ENTRIES) throw new MachineIoError('too-large', `This folder has ${names.length} entries; the limit is ${MAX_ENTRIES}.`)
      const entries: FileEntry[] = []
      for (const name of names) {
        signal?.throwIfAborted()
        // A link that leads out of the workspace, or nowhere, is left out like a file that just went away.
        try { entries.push(entry(name, await stat(await this.inside(join(path, name), signal), { bigint: true }))) } catch { continue }
      }
      return { path, entries }
    })
  }

  async stat(path: string, signal?: AbortSignal): Promise<FileStat> {
    return await this.run(path, async () => {
      const state = await stat(await this.inside(path, signal), { bigint: true })
      return { ...entry(path.slice(path.lastIndexOf('/') + 1), state), path, version: versionOf(state) }
    })
  }

  async peek(path: string, signal?: AbortSignal): Promise<FileStat> { return await this.stat(path, signal) }

  async open(path: string, signal?: AbortSignal): Promise<ByteSource> {
    return await this.run(path, async () => {
      // Without waiting for a writer, should this be a pipe.
      const handle = await open(await this.inside(path, signal), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const state = await handle.stat({ bigint: true })
        if (!state.isFile()) throw new MachineIoError('not-a-file', `${path} is not a file.`)
        // A folder on the way may have become a link in between, so the opened file must still be the one inside.
        const now = await stat(await this.inside(path, signal), { bigint: true })
        if (now.dev !== state.dev || now.ino !== state.ino) throw new MachineIoError('stale-version', `${path} was replaced while it was being opened.`)
        return new HostByteSource(path, state, handle)
      } catch (error) {
        await handle.close()
        throw error
      }
    })
  }

  private async workspace(signal?: AbortSignal): Promise<string> {
    const workspace = await this.workspaceOf(this.sessionId, signal)
    if (workspace === undefined || !isAbsolute(workspace)) throw new OutsideWorkspaceError('This Session is not open, or it has no workspace on the Host.')
    return workspace
  }

  /** The real path, without links. The workspace is asked for every time, because a Session can move to another one. */
  private async inside(path: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const root = await realpath(await this.workspace(signal)), real = await realpath(path), way = relative(root, real)
    if (way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way)) throw new OutsideWorkspaceError(`${path} is outside this Session’s workspace.`)
    return real
  }

  private async run<T>(path: string, work: () => Promise<T>): Promise<T> {
    try { return await work() } catch (error) { throw asIoError(error, path) }
  }
}

class HostByteSource implements ByteSource {
  readonly name: string
  readonly size: number
  readonly version: FileVersion
  private closing: Promise<void> | undefined

  constructor(private readonly path: string, state: BigIntStats, private readonly handle: FileHandle) {
    this.name = path.slice(path.lastIndexOf('/') + 1)
    this.size = Number(state.size)
    this.version = versionOf(state)
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = new Uint8Array(Math.max(0, Math.min(length, this.size - offset)))
    for (let done = 0; done < bytes.length;) {
      signal?.throwIfAborted()
      if (this.closing !== undefined) throw new MachineIoError('aborted', 'The file was closed.')
      const { bytesRead } = await this.handle.read(bytes, done, Math.min(CHUNK_BYTES, bytes.length - done), offset + done).catch((error: unknown) => { throw asIoError(error, this.path) })
      if (bytesRead === 0) throw new MachineIoError('stale-version', `${this.path} became shorter while it was read.`)
      done += bytesRead
    }
    return bytes
  }

  async* stream({ start = 0, end = this.size, signal }: { readonly start?: number; readonly end?: number; readonly signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array, void, void> {
    const stop = Math.min(end, this.size)
    for (let at = start; at < stop; at += CHUNK_BYTES) yield await this.read(at, Math.min(CHUNK_BYTES, stop - at), signal)
  }

  async close(): Promise<void> { await (this.closing ??= this.handle.close()) }
}

const versionOf = (state: BigIntStats): FileVersion => `host:${state.dev}:${state.ino}:${state.size}:${state.mtimeNs}` as FileVersion

const kindOf = (state: BigIntStats): EntryKind => state.isFile() ? 'file' : state.isDirectory() ? 'directory' : 'other'
const entry = (name: string, state: BigIntStats): FileEntry => ({ name, kind: kindOf(state), size: Number(state.size), modifiedAt: Number(state.mtimeMs), mode: Number(state.mode & 0o7777n) })

const CODES: Readonly<Record<string, MachineIoErrorCode>> = {
  ENOENT: 'not-found', ENOTDIR: 'not-found', ELOOP: 'not-found', EACCES: 'permission-denied', EPERM: 'permission-denied', EMFILE: 'busy', ENFILE: 'busy',
}

/** Only what Node reports about the file is translated; everything else passes as it is. */
function asIoError(error: unknown, path: string): unknown {
  const code = error instanceof Error && 'syscall' in error && 'code' in error ? String(error.code) : undefined
  return code === undefined ? error : new MachineIoError(CODES[code] ?? 'unsupported', `${path} could not be read (${code}).`, { cause: error })
}
