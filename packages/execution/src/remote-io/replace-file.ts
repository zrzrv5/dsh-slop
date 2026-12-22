import { randomBytes } from 'node:crypto'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import { abortable, throwIfAborted } from './abort.ts'
import { hasStatus, toMachineIoError } from './errors.ts'
import { READ_CHUNK_BYTES } from './pipelined-read.ts'
import { displayPath, siblingPath } from './remote-path.ts'
import { OpenFlag, SftpStatus, type SftpAttributes, type SftpClient } from './sftp-client.ts'

export interface ReplaceFileRequest {
  readonly client: SftpClient
  /** The file itself, never a symlink to it. */
  readonly path: Buffer
  readonly content: Uint8Array
  /** Current attributes, or undefined to create a file that must not exist. */
  readonly existing: SftpAttributes | undefined
  /** Runs after the temporary file is complete, immediately before the swap. */
  readonly verify: () => Promise<void>
  /** Remove a leftover on another channel after this one failed. */
  readonly removeLater: (path: Buffer) => void
  readonly signal?: AbortSignal
}

/**
 * Write a complete sibling file, then swap it in.
 *
 * With `posix-rename@openssh.com` the swap is atomic. Plain SFTP v3 rename refuses an
 * existing destination, so without the extension the original is first renamed to a
 * backup. Both renames leave in one write, which keeps the moment without a file at the
 * path to the server's own processing time; if the second fails, the first is undone.
 * A server that dies exactly between them leaves the complete original under the backup
 * name, which the error states.
 */
export async function replaceFile(request: ReplaceFileRequest): Promise<void> {
  const { client, path, content, existing, signal } = request
  const token = `.dsh-slop-${randomBytes(8).toString('hex')}`
  const temporary = siblingPath(path, `${token}.tmp`)
  let created = false
  try {
    if (existing !== undefined) {
      // A swap needs only directory permission. Respect the file's own: this opens it
      // for writing without changing it.
      client.discardHandle(await abortable(client.open(path, OpenFlag.write), signal, late => client.discardHandle(late)))
    }
    // The file may exist from here on, even if the reply never arrives.
    created = true
    // Private until it carries the original's mode; a new file gets the account's default.
    const handle = await createTemporary(client, path, temporary, existing === undefined ? 0o666 : 0o600, signal)
    try { await fillTemporary(client, handle, path, content, existing, signal) } catch (error) { client.discardHandle(handle); throw error }
    await request.verify()
    throwIfAborted(signal)
    // Not cancellable from here: the swap either happened or it did not.
    if (existing === undefined) await createFinal(client, temporary, path)
    else if (client.extensions.has('posix-rename@openssh.com')) await client.posixRename(temporary, path)
    else await swapThroughBackup(client, temporary, path, siblingPath(path, `${token}.bak`), request.removeLater)
  } catch (error) {
    if (created) await client.remove(temporary).catch((failure: unknown) => { if (!hasStatus(failure, SftpStatus.noSuchFile)) request.removeLater(temporary) })
    throw toMachineIoError(error, path, { code: 'unsupported', message: `The Machine could not replace ${displayPath(path)}; the original is unchanged.` })
  }
}

async function createTemporary(client: SftpClient, path: Buffer, temporary: Buffer, mode: number, signal?: AbortSignal): Promise<Buffer> {
  try {
    return await abortable(client.open(temporary, OpenFlag.write | OpenFlag.create | OpenFlag.exclusive, mode), signal, late => client.discardHandle(late))
  } catch (error) {
    if (hasStatus(error, SftpStatus.permissionDenied)) throw new MachineIoError('permission-denied', `The Machine account may not create files in the directory of ${displayPath(path)}, which a safe save needs.`, { cause: error })
    const space = hasStatus(error, SftpStatus.failure) ? await client.space(siblingPath(path, '.')).catch(() => undefined) : undefined
    if (space !== undefined && (space.freeBytes === 0 || space.freeInodes === 0)) throw noSpace(path, error)
    throw error
  }
}

async function fillTemporary(client: SftpClient, handle: Buffer, path: Buffer, content: Uint8Array, existing: SftpAttributes | undefined, signal?: AbortSignal): Promise<void> {
  const initial = client.fstat(handle)
  initial.catch(() => undefined)
  try {
    await writeAll(client, handle, content, signal)
    const { uid, gid } = await abortable(initial, signal)
    if (existing !== undefined) {
      if (existing.uid !== undefined && uid !== undefined && existing.uid !== uid) throw new MachineIoError('unsupported', `${displayPath(path)} belongs to another account, and a safe save would change its owner.`)
      if (existing.gid !== undefined && uid !== undefined && existing.gid !== gid) {
        await abortable(client.fsetstat(handle, { uid, gid: existing.gid }), signal).catch((error: unknown) => {
          if (error instanceof MachineIoError) throw error
          throw new MachineIoError('unsupported', `A safe save cannot keep the group of ${displayPath(path)}.`, { cause: error })
        })
      }
      if (existing.mode !== undefined) await abortable(client.fsetstat(handle, { mode: existing.mode & 0o7777 }), signal)
    }
    if (client.extensions.has('fsync@openssh.com')) await abortable(client.fsync(handle), signal)
    // Network file systems may report a full quota only here.
    const { size } = await abortable(client.fstat(handle), signal)
    await abortable(client.closeHandle(handle), signal)
    if (size !== content.byteLength) throw noSpace(path, undefined)
  } catch (error) {
    // Writing, flushing or closing a new regular file fails generically when no space is left.
    if (hasStatus(error, SftpStatus.failure)) throw noSpace(path, error)
    throw error
  }
}

async function writeAll(client: SftpClient, handle: Buffer, content: Uint8Array, signal?: AbortSignal): Promise<void> {
  const window: Promise<void>[] = []
  for (let offset = 0; offset < content.byteLength; offset += READ_CHUNK_BYTES) {
    throwIfAborted(signal)
    const write = client.write(handle, offset, content.subarray(offset, offset + READ_CHUNK_BYTES))
    write.catch(() => undefined)
    window.push(write)
    if (window.length >= 32) await abortable(window.shift()!, signal)
  }
  for (const write of window) await abortable(write, signal)
}

/** Publish a new file without ever replacing one that appeared meanwhile. */
async function createFinal(client: SftpClient, temporary: Buffer, path: Buffer): Promise<void> {
  try { await client.rename(temporary, path) } catch (error) {
    if (hasStatus(error, SftpStatus.failure) && await client.lstat(path).then(() => true, () => false)) throw new MachineIoError('stale-version', `${displayPath(path)} was created meanwhile; nothing was written.`, { cause: error })
    throw error
  }
}

async function swapThroughBackup(client: SftpClient, temporary: Buffer, path: Buffer, backup: Buffer, removeLater: (path: Buffer) => void): Promise<void> {
  const [moved, published] = await Promise.allSettled([client.rename(path, backup), client.rename(temporary, path)])
  if (published.status === 'fulfilled') {
    if (moved.status === 'fulfilled') await client.remove(backup).catch(() => removeLater(backup))
    return
  }
  if (moved.status === 'fulfilled') {
    await client.rename(backup, path).catch((error: unknown) => {
      throw new MachineIoError('transport', `The save was interrupted. The original of ${displayPath(path)} is complete at ${displayPath(backup)}.`, { cause: error })
    })
  } else if (!client.usable) {
    throw new MachineIoError('transport', `The connection failed during the save. If ${displayPath(path)} is missing, its original is complete at ${displayPath(backup)}.`, { cause: published.reason })
  }
  throw published.reason
}

function noSpace(path: Buffer, cause: unknown): MachineIoError {
  return new MachineIoError('no-space', `The Machine could not store ${displayPath(path)}. The disk or this account's quota is probably full; the original is unchanged.`, { cause })
}
