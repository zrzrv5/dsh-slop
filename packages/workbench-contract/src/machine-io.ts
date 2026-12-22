/** Machine file and terminal access. Implemented by `@dsh-slop/execution`; consumed through these types only. */

/**
 * A POSIX path on one saved Machine.
 * In every path and name, a byte that is not valid UTF-8 appears as the lone surrogate U+DC00 + byte.
 * JSON keeps it; `encodeURIComponent` throws on it, so send paths in JSON bodies and never in URLs.
 */
export interface MachinePath {
  readonly machineId: string
  /** Absolute remote path. */
  readonly path: string
}

/** A file on the Host itself, inside the workspace of one DSH Session. Read only, and never outside that workspace. */
export interface HostPath {
  readonly sessionId: string
  /** Absolute path. */
  readonly path: string
}

export type MachineIoErrorCode =
  | 'not-connected' // No ready SSH connection. The UI offers sign-in through the existing Machine flow.
  | 'busy' // Connected, but no further session is allowed right now. Closing a terminal or waiting may help.
  | 'not-found'
  | 'permission-denied'
  | 'not-a-file'
  | 'not-a-directory'
  | 'already-exists'
  | 'not-empty' // The directory has entries. Nothing was removed.
  | 'stale-version' // The file changed since the caller read it. Nothing was written.
  | 'too-large'
  | 'no-space'
  | 'unsupported'
  | 'aborted'
  | 'transport' // The connection failed mid-operation; a write's outcome may be unknown.

export class MachineIoError extends Error {
  override readonly name = 'MachineIoError'
  constructor(readonly code: MachineIoErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

/** Opaque equality token for one observed file state. Compare with `===`; never parse it. */
export type FileVersion = string & { readonly __fileVersion: unique symbol }

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other'

/** For a symlink that resolves, `size`, `modifiedAt` and `mode` describe the target. */
export interface FileEntry {
  readonly name: string
  readonly kind: EntryKind
  /** For a symlink: what it resolves to, or `missing`. Absent when not resolved. */
  readonly target?: EntryKind | 'missing'
  readonly size: number
  /** Milliseconds since the epoch. */
  readonly modifiedAt: number
  readonly mode: number
}

export interface DirectoryPage {
  readonly path: string
  readonly entries: readonly FileEntry[]
  /** Present when more entries follow; pass it back unchanged. */
  readonly nextCursor?: string
}

export interface FileStat extends FileEntry {
  readonly path: string
  readonly version: FileVersion
}

/**
 * Random and sequential access to bytes, local or remote. Trajectory readers depend on this and never on SSH.
 * Reads are raw: a `.gz` source yields compressed bytes.
 */
export interface ByteSource {
  /** Name used for format detection, for example `Run.dump.gz`. */
  readonly name: string
  /** Size when opened. A growing file is reopened, not extended. */
  readonly size: number
  readonly version: FileVersion
  /** Read exactly `length` bytes, fewer only at end of file. */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>
  /** Read `[start, end)` in order with prefetch and backpressure. Ending iteration early releases the transfer. */
  stream(options?: { readonly start?: number; readonly end?: number; readonly signal?: AbortSignal }): AsyncIterable<Uint8Array>
  close(): Promise<void>
}

export interface TextFile {
  readonly text: string
  readonly version: FileVersion
  /** Preserved on save. */
  readonly encoding: 'utf-8' | 'utf-8-bom'
  /** `\r\n` only when every line ends that way; `text` then uses `\n`. Otherwise `text` is verbatim and may contain `\r`. */
  readonly eol: '\n' | '\r\n'
}

export interface MachineFiles {
  home(machineId: string, signal?: AbortSignal): Promise<string>
  list(target: MachinePath, options?: { readonly cursor?: string; readonly limit?: number; readonly signal?: AbortSignal }): Promise<DirectoryPage>
  /** `brief` is for checks that repeat by themselves: they never keep a session open for later use. */
  stat(target: MachinePath, signal?: AbortSignal, options?: { readonly brief?: boolean }): Promise<FileStat>
  open(target: MachinePath, signal?: AbortSignal): Promise<ByteSource>
  /** Fails with `too-large` or, for bytes that are not valid UTF-8, `unsupported`. */
  readText(target: MachinePath, options?: { readonly maxBytes?: number; readonly signal?: AbortSignal }): Promise<TextFile>
  /**
   * Replace the file only while it still has `expected`; `null` means it must not exist.
   * Keeps mode and follows a symlink to its target. A failed write leaves the original intact.
   */
  writeText(target: MachinePath, file: Omit<TextFile, 'version'>, expected: FileVersion | null, signal?: AbortSignal): Promise<FileStat>
  createDirectory(target: MachinePath, signal?: AbortSignal): Promise<void>
  /** Never replaces an existing destination. */
  rename(target: MachinePath, destination: string, signal?: AbortSignal): Promise<void>
  /** One file, one symlink itself, or one empty directory. There is no recursive removal. */
  remove(target: MachinePath, expected: FileVersion, signal?: AbortSignal): Promise<void>
}

export interface MachineTerminal {
  readonly id: string
  readonly output: AsyncIterable<Uint8Array>
  /** Settles when the remote shell ends; rejects when the transport fails. */
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal?: string }>
  write(data: Uint8Array): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  close(): Promise<void>
}

export interface MachineTerminals {
  /** Open an interactive login shell on the Machine's existing authenticated connection. */
  open(request: { readonly machineId: string; readonly cwd?: string; readonly cols: number; readonly rows: number; readonly signal?: AbortSignal }): Promise<MachineTerminal>
}
