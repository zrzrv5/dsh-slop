import { createHash } from 'node:crypto'
import { MachineIoError, type EntryKind, type FileStat, type FileVersion } from '@dsh-slop/workbench-contract'
import { abortable } from './abort.ts'
import { hasStatus } from './errors.ts'
import { readRange } from './pipelined-read.ts'
import { displayPath, remoteBasename } from './remote-path.ts'
import { OpenFlag, SftpStatus, SftpStatusError, type SftpAttributes, type SftpClient } from './sftp-client.ts'

/**
 * SFTP v3 reports size and a one-second modification time, so attributes alone miss a
 * same-size change within one second. Files up to this size also carry a content digest
 * in their version, which catches every change. For a larger file such a change stays
 * invisible in the version; `writeText` compares contents as well.
 */
export const DIGEST_LIMIT_BYTES = 1024 * 1024

export function entryKind(attributes: SftpAttributes): EntryKind {
  switch ((attributes.mode ?? 0) & 0o170000) {
    case 0o100000: return 'file'
    case 0o040000: return 'directory'
    case 0o120000: return 'symlink'
    default: return 'other'
  }
}

export function contentDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** What a path names now, seen through a final symlink. */
export interface RemoteState {
  readonly kind: EntryKind
  /** Attributes after following links; undefined for a dangling link. */
  readonly target: SftpAttributes | undefined
  readonly own: SftpAttributes
  readonly link?: Buffer
}

export async function remoteState(client: SftpClient, path: Buffer, signal?: AbortSignal): Promise<RemoteState> {
  const following = client.stat(path).catch((error: unknown) => {
    if (error instanceof SftpStatusError) return undefined
    throw error
  })
  following.catch(() => undefined)
  const own = await abortable(client.lstat(path), signal)
  const target = await abortable(following, signal)
  const kind = entryKind(own)
  if (kind !== 'symlink') return { kind, own, target: target ?? own }
  return { kind, own, target, link: await abortable(client.readlink(path), signal) }
}

export async function remoteStateIfExists(client: SftpClient, path: Buffer, signal?: AbortSignal): Promise<RemoteState | undefined> {
  try { return await remoteState(client, path, signal) } catch (error) {
    if (hasStatus(error, SftpStatus.noSuchFile)) return undefined
    throw error
  }
}

/** Version of a state. `digest` is required for a readable regular file within the digest limit. */
export function fileVersion(state: RemoteState, digest?: string): FileVersion {
  const link = state.link === undefined ? '' : `link:${contentDigest(state.link)}:`
  const { target } = state
  if (target === undefined) return `${link}missing` as FileVersion
  const kind = entryKind(target)
  // A directory's size is a file system detail; its time changes with its entries.
  return `${link}${kind}:${kind === 'file' ? target.size ?? 0 : ''}:${target.mtime ?? 0}:${digest ?? ''}` as FileVersion
}

export function needsDigest(state: RemoteState): boolean {
  return state.target !== undefined && entryKind(state.target) === 'file' && (state.target.size ?? 0) <= DIGEST_LIMIT_BYTES
}

export interface StableContent {
  readonly bytes: Uint8Array
  readonly attributes: SftpAttributes
}

/** Read an open regular file whose size and time are the same before and after. */
export async function readStable(client: SftpClient, handle: Buffer, limit: number, signal?: AbortSignal): Promise<StableContent> {
  let before = await abortable(client.fstat(handle), signal)
  for (let attempt = 1; ; attempt++) {
    const size = before.size ?? 0
    if (size > limit) throw new MachineIoError('too-large', `The file is ${size} bytes; the limit is ${limit}.`)
    const bytes = await readRange((offset, length) => client.read(handle, offset, length), 0, size, signal === undefined ? {} : { signal })
    const after = await abortable(client.fstat(handle), signal)
    const stable = bytes.byteLength === size && after.size === before.size && after.mtime === before.mtime
    // A file that never rests (an active log) yields its state at the start of the last
    // read. The next comparison sees the later writes, so a save cannot overwrite them.
    if (stable || (attempt >= 3 && bytes.byteLength === size)) return { bytes, attributes: before }
    if (attempt >= 5) throw new MachineIoError('stale-version', 'The file keeps changing while it is read.')
    before = after
  }
}

/** Attributes and version of a path. Small readable files are read for their digest. */
export async function observe(client: SftpClient, path: Buffer, signal?: AbortSignal): Promise<{ readonly state: RemoteState; readonly version: FileVersion }> {
  const state = await remoteState(client, path, signal)
  if (!needsDigest(state)) return { state, version: fileVersion(state) }
  let handle: Buffer
  try { handle = await abortable(client.open(path, OpenFlag.read), signal, late => client.discardHandle(late)) } catch (error) {
    if (error instanceof SftpStatusError) return { state, version: fileVersion(state, 'unreadable') }
    throw error
  }
  try {
    const { bytes, attributes } = await readStable(client, handle, DIGEST_LIMIT_BYTES, signal)
    const current = { ...state, target: attributes, ...(state.kind === 'symlink' ? {} : { own: attributes }) }
    return { state: current, version: fileVersion(current, contentDigest(bytes)) }
  } catch (error) {
    // It grew past the limit meanwhile: attributes are the whole version now.
    if (error instanceof MachineIoError && error.code === 'too-large') return await observe(client, path, signal)
    throw error
  } finally { client.discardHandle(handle) }
}

/** A symlink that resolves reports its target's size, time and mode. */
export function fileStat(path: string, state: RemoteState, version: FileVersion): FileStat {
  const shown = state.target ?? state.own
  return {
    name: remoteBasename(path), path, version, kind: state.kind,
    ...(state.kind === 'symlink' ? { target: state.target === undefined ? 'missing' as const : entryKind(state.target) } : {}),
    size: shown.size ?? 0, modifiedAt: (shown.mtime ?? 0) * 1000, mode: (shown.mode ?? 0) & 0o7777,
  }
}

export function requireFile(state: RemoteState, path: string): SftpAttributes {
  const { target } = state
  if (target === undefined) throw new MachineIoError('not-found', `${displayPath(path)} is a link whose target does not exist.`)
  // Opening a FIFO or device could block the server, so only regular files are opened.
  if (entryKind(target) !== 'file') throw new MachineIoError('not-a-file', `${displayPath(path)} is not a regular file.`)
  return target
}
