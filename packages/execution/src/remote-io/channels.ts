import type { Readable, Writable } from 'node:stream'
import type { MachineId } from '@dsh-slop/core'

/** The server or this Host refused one more channel on a connection that is otherwise ready. */
export class ChannelRefusedError extends Error {
  override readonly name = 'ChannelRefusedError'
}

export interface ChannelEnd {
  /** The channel never opened because of a session limit. */
  readonly refused: boolean
  /** Bounded local diagnostic; empty when the channel ended normally. */
  readonly detail: string
}

/** One SFTP subsystem channel carrying raw protocol bytes. */
export interface SftpChannel {
  readonly readable: Readable
  readonly writable: Writable
  /** Settles once when the channel is gone. Never rejects. */
  readonly closed: Promise<ChannelEnd>
  close(): void
}

export interface ShellRequest {
  /** Omit for the account's own login shell. */
  readonly command?: string
  readonly cols: number
  readonly rows: number
}

export interface ShellChannel {
  readonly output: Readable
  /** Whether the server confirmed the channel. OpenSSH reports that only through output or an early exit. */
  readonly confirmed: boolean
  /** Rejects with `transport` when the connection fails. */
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal?: string }>
  /** Why the terminal is silent, when the Host can tell. */
  silenceReason?(): Promise<string | undefined>
  write(data: Uint8Array): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  close(): Promise<void>
}

/**
 * Extra channels on a Machine's existing authenticated connection. Implementations never
 * start a connection or a login: they fail with `not-connected`, or with
 * {@link ChannelRefusedError} when a ready connection has no channel left.
 */
export interface MachineChannels {
  /** Changes when the Machine's connection settings change; undefined when it has none. */
  identity(machineId: MachineId): Promise<string | undefined>
  isReady(machineId: MachineId): Promise<boolean>
  openSftp(machineId: MachineId, signal?: AbortSignal): Promise<SftpChannel>
  openShell(machineId: MachineId, request: ShellRequest, signal?: AbortSignal): Promise<ShellChannel>
}
